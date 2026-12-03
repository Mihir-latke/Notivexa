const crypto = require('crypto');
const nodemailer = require('nodemailer');

// In-memory store for recent OTP previews in automated tests
const recentOtpStore = new Map();

// Deduplication and in-flight coalescing maps to prevent duplicate emails
const DEDUPE_TTL_MS = 15 * 1000;
const DEDUPE_MAX_ENTRIES = 500;
const recentDispatchCache = new Map();
const inFlightDispatches = new Map();

// Singleton pooled Gmail SMTP transporter state
let cachedTransportState = {
  key: null,
  transporter: null,
  verified: false,
  lastVerifyAt: 0,
  lastVerifyError: null
};

const VERIFY_CACHE_TTL_MS = 60 * 1000;
const DEFAULT_GMAIL_HOST = 'smtp.gmail.com';
const DEFAULT_GMAIL_PORT = 587;
const DEFAULT_FROM_NAME = 'Notivexa Security';
const SIMPLE_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function maskEmail(email) {
  if (!email || typeof email !== 'string' || !email.includes('@')) return String(email || '');
  const [local, domain] = email.split('@');
  if (local.length <= 2) return `${local[0] || '*'}***@${domain}`;
  return `${local[0]}${'*'.repeat(Math.min(6, local.length - 2))}${local[local.length - 1]}@${domain}`;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isLocalSmtpHost(host) {
  if (!host || typeof host !== 'string') return false;
  const h = host.trim().toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '0.0.0.0' || h === '::1';
}

function isPlaceholderSecret(val) {
  if (!val || typeof val !== 'string') return false;
  return /^(your_|your-|replace_with|changeme|example|app_password|<)/i.test(val.trim());
}

function parsePositiveInt(raw, fallback) {
  const n = parseInt(String(raw || '').trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseFromHeader(rawFrom, fallbackEmail, defaultName = DEFAULT_FROM_NAME) {
  const candidate = (rawFrom || '').trim();
  if (candidate) {
    const match = candidate.match(/^(?:"?([^"]*?)"?\s*)?<([^>\s]+@[^>\s]+)>$/);
    if (match) {
      const displayName = (match[1] || defaultName).trim() || defaultName;
      const emailAddr = match[2].trim();
      return {
        raw: `"${displayName}" <${emailAddr}>`,
        name: displayName,
        email: emailAddr
      };
    }
    if (SIMPLE_EMAIL_REGEX.test(candidate)) {
      return {
        raw: `"${defaultName}" <${candidate}>`,
        name: defaultName,
        email: candidate
      };
    }
    return { raw: candidate, name: defaultName, email: '' };
  }
  const safeEmail = (fallbackEmail || '').trim();
  if (safeEmail && SIMPLE_EMAIL_REGEX.test(safeEmail)) {
    return {
      raw: `"${defaultName}" <${safeEmail}>`,
      name: defaultName,
      email: safeEmail
    };
  }
  return { raw: '', name: defaultName, email: '' };
}

function sanitizeErrorMessage(message, secret) {
  let out = String(message || 'Email delivery error');
  if (secret && typeof secret === 'string' && secret.length >= 4) {
    out = out.split(secret).join('[REDACTED]');
  }
  out = out.replace(/(AUTH\s+(?:PLAIN|LOGIN)\s+)[A-Za-z0-9+/=]+/gi, '$1[REDACTED]');
  return out;
}

/**
 * Reads Gmail SMTP configuration exclusively from EMAIL_* environment variables
 * (falling back seamlessly to legacy SMTP_* variables so local setups continue working).
 * Any legacy third-party HTTPS provider keys (Resend/Brevo/SendGrid/Mailgun) are ignored.
 */
function getEmailConfig() {
  const rawHost = (process.env.EMAIL_HOST || process.env.SMTP_HOST || DEFAULT_GMAIL_HOST).trim();
  const smtpHost = rawHost || DEFAULT_GMAIL_HOST;

  const rawPortStr = (process.env.EMAIL_PORT || process.env.SMTP_PORT || String(DEFAULT_GMAIL_PORT)).trim();
  const parsedPort = parseInt(rawPortStr, 10);
  const validPort = Number.isFinite(parsedPort) && parsedPort > 0 && parsedPort <= 65535;
  const smtpPort = validPort ? parsedPort : DEFAULT_GMAIL_PORT;

  const rawSecureEnv = process.env.EMAIL_SECURE !== undefined && process.env.EMAIL_SECURE !== ''
    ? process.env.EMAIL_SECURE
    : (process.env.SMTP_SECURE !== undefined && process.env.SMTP_SECURE !== ''
      ? process.env.SMTP_SECURE
      : undefined);

  const smtpSecure = rawSecureEnv !== undefined
    ? String(rawSecureEnv).trim().toLowerCase() === 'true'
    : smtpPort === 465;

  const smtpUser = (process.env.EMAIL_USER || process.env.SMTP_USER || '').trim();
  const smtpPass = (process.env.EMAIL_PASS || process.env.SMTP_PASS || '').trim();
  const rawFrom = (process.env.EMAIL_FROM || process.env.SMTP_FROM || '').trim();

  const from = parseFromHeader(rawFrom, smtpUser, DEFAULT_FROM_NAME);
  const hasFromAddress = Boolean(from.email && SIMPLE_EMAIL_REGEX.test(from.email));
  const senderMatched = !smtpUser || (hasFromAddress && from.email.toLowerCase() === smtpUser.toLowerCase());

  const isProd = process.env.NODE_ENV === 'production';
  const localHostBlocked = isProd && isLocalSmtpHost(smtpHost);
  const placeholderPass = isPlaceholderSecret(smtpPass);

  let configErrorCode = null;
  let configIssue = null;

  if (!smtpUser || !smtpPass) {
    configErrorCode = 'EMAIL_NOT_CONFIGURED';
    if (!smtpUser && !smtpPass) {
      configIssue = 'Gmail SMTP credentials are not configured (set EMAIL_USER and EMAIL_PASS).';
    } else if (!smtpUser) {
      configIssue = 'EMAIL_USER is missing for Gmail SMTP authentication.';
    } else {
      configIssue = 'EMAIL_PASS is missing. Set a Google App Password in EMAIL_PASS.';
    }
  } else if (placeholderPass) {
    configErrorCode = 'EMAIL_NOT_CONFIGURED';
    configIssue = 'EMAIL_PASS is set to a placeholder value. Configure a valid Google App Password.';
  } else if (localHostBlocked) {
    configErrorCode = 'EMAIL_NOT_CONFIGURED';
    configIssue = 'Localhost SMTP host is disallowed in production.';
  } else if (!smtpHost || !validPort) {
    configErrorCode = 'EMAIL_NOT_CONFIGURED';
    configIssue = 'SMTP host or port configuration is invalid.';
  } else if (rawFrom && !hasFromAddress) {
    configErrorCode = 'INVALID_SENDER';
    configIssue = 'EMAIL_FROM is invalid. Set EMAIL_FROM using format "Notivexa Security" <notivexahelp@gmail.com>.';
  } else if (!senderMatched) {
    configErrorCode = 'INVALID_SENDER';
    configIssue = 'EMAIL_FROM address must match authenticated Gmail SMTP EMAIL_USER.';
  }

  const smtpConfigured = Boolean(
    smtpHost &&
    validPort &&
    smtpUser &&
    smtpPass &&
    !placeholderPass &&
    !localHostBlocked &&
    hasFromAddress &&
    senderMatched
  );

  return {
    providerMode: 'smtp',
    smtpUser,
    smtpPass,
    smtpHost,
    smtpPort,
    smtpSecure,
    requireTLS: !smtpSecure && !isLocalSmtpHost(smtpHost),
    localHostBlocked,
    smtpConfigured,
    from,
    hasFromAddress,
    senderMatched,
    configErrorCode,
    configIssue
  };
}

function buildTransportKey(cfg) {
  return crypto.createHash('sha256').update(JSON.stringify({
    host: cfg.smtpHost,
    port: cfg.smtpPort,
    secure: cfg.smtpSecure,
    requireTLS: cfg.requireTLS,
    user: cfg.smtpUser,
    passLen: cfg.smtpPass.length,
    passDigest: crypto.createHash('sha256').update(cfg.smtpPass).digest('hex')
  })).digest('hex');
}

function resetTransporter() {
  if (cachedTransportState.transporter && typeof cachedTransportState.transporter.close === 'function') {
    try {
      cachedTransportState.transporter.close();
    } catch {}
  }
  cachedTransportState = {
    key: null,
    transporter: null,
    verified: false,
    lastVerifyAt: 0,
    lastVerifyError: null
  };
}

/**
 * Returns a cached, pooled Nodemailer Gmail SMTP transporter with STARTTLS & bounded timeouts.
 * Never switches providers or exposes raw credentials.
 */
function getTransporter(cfg = getEmailConfig()) {
  if (!cfg.smtpConfigured) return null;

  const key = buildTransportKey(cfg);
  if (cachedTransportState.transporter && cachedTransportState.key === key) {
    return cachedTransportState.transporter;
  }

  resetTransporter();

  const rejectUnauthorized = process.env.SMTP_TLS_REJECT_UNAUTHORIZED !== 'false';
  const smtpFamily = parseInt(process.env.SMTP_FAMILY || '4', 10);

  const transportOptions = {
    host: cfg.smtpHost,
    port: cfg.smtpPort,
    secure: cfg.smtpSecure,
    requireTLS: cfg.requireTLS,
    pool: true,
    maxConnections: 3,
    maxMessages: 50,
    family: smtpFamily === 6 ? 6 : 4,
    auth: {
      user: cfg.smtpUser,
      pass: cfg.smtpPass
    },
    connectionTimeout: parsePositiveInt(process.env.SMTP_CONNECTION_TIMEOUT_MS, 10000),
    greetingTimeout: parsePositiveInt(process.env.SMTP_GREETING_TIMEOUT_MS, 10000),
    socketTimeout: parsePositiveInt(process.env.SMTP_SOCKET_TIMEOUT_MS, 15000),
    tls: {
      minVersion: 'TLSv1.2',
      rejectUnauthorized,
      servername: cfg.smtpHost
    }
  };

  const transporter = nodemailer.createTransport(transportOptions);
  cachedTransportState = {
    key,
    transporter,
    verified: false,
    lastVerifyAt: 0,
    lastVerifyError: null
  };
  return transporter;
}

function getProviderChain(cfg = getEmailConfig()) {
  return cfg.smtpConfigured ? ['smtp'] : [];
}

function isSmtpConfigured() {
  return getEmailConfig().smtpConfigured;
}

function isEmailConfigured() {
  return isSmtpConfigured();
}

function getActiveProvider() {
  return isSmtpConfigured() ? 'smtp' : 'unconfigured';
}

function getEmailStatus(cfg = getEmailConfig()) {
  const configuredProviders = getProviderChain(cfg);
  return {
    configured: cfg.smtpConfigured,
    provider: cfg.smtpConfigured ? 'smtp' : 'unconfigured',
    configuredProviders,
    transportMode: 'gmail_smtp',
    host: cfg.smtpHost,
    port: cfg.smtpPort,
    secure: cfg.smtpSecure,
    requireTLS: cfg.requireTLS,
    hasFromAddress: Boolean(cfg.hasFromAddress),
    senderConfigured: Boolean(cfg.smtpConfigured && cfg.hasFromAddress && cfg.senderMatched),
    fromAddress: cfg.from?.email ? maskEmail(cfg.from.email) : null,
    issue: cfg.configIssue || null
  };
}

/**
 * Classifies Gmail SMTP transport, network, TLS, auth, and policy errors accurately
 * without leaking credentials or causing needless login retry stalls.
 */
function classifyEmailError(err, cfg = null) {
  const code = String(err?.code || '').toUpperCase();
  const responseCode = Number(err?.responseCode || err?.statusCode || 0);
  const command = String(err?.command || '').toUpperCase();
  const rawParts = [err?.message || 'Email delivery error', err?.response].filter(Boolean).join(' | ');
  const rawMsg = sanitizeErrorMessage(rawParts, cfg?.smtpPass);

  const isDnsError = (
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    code === 'EDNS' ||
    /getaddrinfo|enotfound|eai_again/i.test(rawMsg)
  );

  const isTlsError = (
    code === 'ETLS' ||
    code === 'CERT_HAS_EXPIRED' ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    /starttls|tls|ssl handshake|wrong version number|self[- ]signed certificate|certificate/i.test(rawMsg)
  );

  const isAuth = (
    code === 'EAUTH' ||
    responseCode === 535 ||
    responseCode === 534 ||
    /invalid login|username and password not accepted|badcredentials|application-specific password|web login required|authentication failed|5\.7\.8|5\.7\.14/i.test(rawMsg)
  );

  const isGmailRestriction = (
    responseCode === 534 ||
    (responseCode === 554 && /daily|quota|limit|blocked|spam|policy/i.test(rawMsg)) ||
    (responseCode === 421 && /try again later|temporarily|rate|limit/i.test(rawMsg)) ||
    /daily user sending limit|application-specific password|web login required|unusual sign-in|suspended/i.test(rawMsg)
  );

  const isSenderError = (
    !isAuth &&
    (
      code === 'INVALID_SENDER' ||
      command === 'MAIL FROM' ||
      ((responseCode === 550 || responseCode === 553) && /sender|from|mail from|address rejected|5\.7\.1/i.test(rawMsg)) ||
      /sender.*rejected|invalid sender|from address/i.test(rawMsg)
    )
  );

  const isRecipientError = (
    !isAuth &&
    !isSenderError &&
    (
      code === 'INVALID_RECIPIENT' ||
      command === 'RCPT TO' ||
      ((responseCode === 550 || responseCode === 551 || responseCode === 553 || responseCode === 554) &&
        /recipient|user unknown|no such user|mailbox unavailable|does not exist|invalid.*address/i.test(rawMsg))
    )
  );

  const isRateLimited = (
    !isAuth &&
    !isSenderError &&
    !isRecipientError &&
    (responseCode === 421 || responseCode === 450 || responseCode === 451 || responseCode === 452 ||
      /rate limit|quota exceeded|daily user sending limit|too many/i.test(rawMsg))
  );

  const isTimeout = (
    !isDnsError &&
    !isTlsError &&
    (code === 'ETIMEDOUT' || /connection timeout|greeting never received|timed out|timeout/i.test(rawMsg))
  );

  const isConnRefused = (
    !isTimeout &&
    !isDnsError &&
    !isTlsError &&
    (code === 'ECONNECTION' || code === 'ECONNREFUSED' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH')
  );

  const isSocketDrop = (
    !isTimeout &&
    !isTlsError &&
    !isConnRefused &&
    (code === 'ECONNRESET' || code === 'ECONNECTIONRESET' || code === 'EPIPE' || code === 'ESOCKET')
  );

  const isNetwork = isTimeout || isConnRefused || isSocketDrop || isDnsError || isTlsError;

  // Retry once ONLY on mid-session socket drops or transient 4xx SMTP deferrals.
  // Never retry bad credentials, 5xx quota/policy errors, invalid sender/recipient, DNS, TLS, connection refused, or connect timeouts.
  const isRetryable = (
    !isAuth &&
    !isSenderError &&
    !isRecipientError &&
    !isDnsError &&
    !isTlsError &&
    !isTimeout &&
    !isConnRefused &&
    (isSocketDrop || (isRateLimited && responseCode >= 400 && responseCode < 500))
  );

  const isTransient = !isAuth && !isSenderError && !isRecipientError && (isNetwork || isRateLimited);

  let resolvedCode = code;
  if (isTlsError && (!resolvedCode || resolvedCode === 'ESOCKET')) {
    resolvedCode = 'ETLS';
  } else if (isAuth && (!resolvedCode || resolvedCode === 'EAUTH' || responseCode === 534 || responseCode === 535)) {
    resolvedCode = 'EAUTH';
  } else if (!resolvedCode && responseCode) {
    resolvedCode = `SMTP_${responseCode}`;
  } else if (!resolvedCode) {
    resolvedCode = 'EMAIL_DELIVERY_FAILED';
  }

  let safeMessage = 'Email delivery service is temporarily unavailable. Please try again shortly.';
  if (isAuth) {
    safeMessage = responseCode === 534
      ? 'Gmail SMTP authentication restricted: verify Google App Password and account security settings.'
      : 'Gmail SMTP authentication failed. Check EMAIL_USER and Google App Password.';
  } else if (isSenderError) {
    safeMessage = 'Email sender address is invalid or rejected by Gmail SMTP. Ensure EMAIL_FROM matches EMAIL_USER.';
  } else if (isRecipientError) {
    safeMessage = 'Recipient email address was rejected by the mail server.';
  } else if (isTlsError) {
    safeMessage = 'Secure TLS/STARTTLS negotiation with Gmail SMTP failed.';
  } else if (isDnsError) {
    safeMessage = 'Unable to resolve the Gmail SMTP server hostname.';
  } else if (isRateLimited || (isGmailRestriction && responseCode === 554)) {
    safeMessage = 'Gmail sending limit reached temporarily. Please wait a moment and try again.';
  } else if (isTimeout || isConnRefused || isSocketDrop) {
    safeMessage = 'Unable to connect to Gmail SMTP server (port timed out or connection refused). Please try again shortly.';
  }

  return {
    provider: 'smtp',
    code: resolvedCode,
    responseCode,
    isAuth,
    isGmailRestriction,
    isSenderError,
    isRecipientError,
    isRateLimited,
    isDnsError,
    isTlsError,
    isTimeout,
    isConnRefused,
    isSocketDrop,
    isNetwork,
    isTransient,
    isRetryable,
    safeMessage,
    internalMessage: rawMsg
  };
}

/**
 * Verifies live Gmail SMTP connectivity and authentication without exposing secrets.
 */
async function verifyEmailTransport({ force = false } = {}) {
  const cfg = getEmailConfig();

  if (!cfg.smtpConfigured) {
    return {
      ok: false,
      provider: 'unconfigured',
      code: cfg.configErrorCode || 'EMAIL_NOT_CONFIGURED',
      host: cfg.smtpHost,
      port: cfg.smtpPort,
      error: cfg.configIssue || 'Gmail SMTP is not configured.'
    };
  }

  const transporter = getTransporter(cfg);
  if (!transporter) {
    return { ok: false, provider: 'smtp', code: 'ECONFIG', error: 'Gmail SMTP transport could not be initialized.' };
  }

  const now = Date.now();
  if (!force && cachedTransportState.lastVerifyAt && (now - cachedTransportState.lastVerifyAt) < VERIFY_CACHE_TTL_MS) {
    return {
      ok: cachedTransportState.verified,
      provider: 'smtp',
      host: cfg.smtpHost,
      port: cfg.smtpPort,
      cached: true,
      error: cachedTransportState.lastVerifyError
    };
  }

  try {
    await transporter.verify();
    cachedTransportState.verified = true;
    cachedTransportState.lastVerifyAt = Date.now();
    cachedTransportState.lastVerifyError = null;
    console.info(`[Email Verify] Gmail SMTP transport ready (${cfg.smtpHost}:${cfg.smtpPort}, secure=${cfg.smtpSecure}, requireTLS=${cfg.requireTLS})`);
    return {
      ok: true,
      provider: 'smtp',
      host: cfg.smtpHost,
      port: cfg.smtpPort,
      secure: cfg.smtpSecure,
      requireTLS: cfg.requireTLS,
      senderConfigured: Boolean(cfg.hasFromAddress && cfg.senderMatched)
    };
  } catch (err) {
    const info = classifyEmailError(err, cfg);
    cachedTransportState.verified = false;
    cachedTransportState.lastVerifyAt = Date.now();
    cachedTransportState.lastVerifyError = info.safeMessage;
    console.error(`[Email Verify Error] provider=smtp host=${cfg.smtpHost} port=${cfg.smtpPort} code=${info.code}: ${info.internalMessage}`);
    if (info.isTimeout || info.isConnRefused) {
      console.error(`👉 Hint: Outbound SMTP port ${cfg.smtpPort} to ${cfg.smtpHost} is unreachable from this environment (Render Free Tier blocks ports 25/465/587).`);
    }
    return {
      ok: false,
      provider: 'smtp',
      code: info.code,
      host: cfg.smtpHost,
      port: cfg.smtpPort,
      error: info.safeMessage
    };
  }
}

async function sendViaSmtp({ cfg, to, subject, text, html }) {
  const transporter = getTransporter(cfg);
  if (!transporter) {
    const err = new Error('Gmail SMTP transport unavailable');
    err.code = cfg.configErrorCode || 'ECONFIG';
    throw err;
  }
  const info = await transporter.sendMail({
    from: cfg.from.raw,
    replyTo: cfg.from.email,
    to,
    subject,
    text,
    html
  });
  return {
    messageId: info?.messageId || `smtp_${Date.now()}`,
    accepted: info?.accepted || [to],
    rejected: info?.rejected || [],
    provider: 'smtp'
  };
}

function makeDedupeKey({ to, type, subject, otp, text, dedupeKey }) {
  if (dedupeKey && typeof dedupeKey === 'string') return dedupeKey;
  const contentSig = crypto.createHash('sha256').update(`${subject || ''}|${otp || ''}|${otp ? '' : (text || '')}`).digest('hex');
  return `${to}:${type}:${contentSig}`;
}

function getRecentSuccess(dedupeKey) {
  const entry = recentDispatchCache.get(dedupeKey);
  if (!entry) return null;
  if (Date.now() - entry.timestamp > DEDUPE_TTL_MS) {
    recentDispatchCache.delete(dedupeKey);
    return null;
  }
  return entry.result;
}

function recordSuccess(dedupeKey, result) {
  if (recentDispatchCache.size >= DEDUPE_MAX_ENTRIES) {
    const oldest = recentDispatchCache.keys().next().value;
    if (oldest) recentDispatchCache.delete(oldest);
  }
  recentDispatchCache.set(dedupeKey, { timestamp: Date.now(), result });
}

/**
 * Dispatches transactional email strictly via configured Gmail SMTP.
 * Never switches to third-party API providers.
 */
async function sendEmail({
  to,
  subject,
  text,
  html,
  otp,
  type = 'general',
  dedupeKey,
  allowDuplicate = false,
  forceLive = false
}) {
  const normEmail = (to || '').toLowerCase().trim();
  if (!normEmail || !SIMPLE_EMAIL_REGEX.test(normEmail)) {
    return {
      success: false,
      code: 'INVALID_RECIPIENT',
      error: 'A valid recipient email address is required.'
    };
  }

  if (otp) {
    recentOtpStore.set(normEmail, { otp, type, timestamp: Date.now() });
  }

  // Fast-path in Jest automated test suite unless forceLive is explicitly requested
  if (process.env.NODE_ENV === 'test' && !forceLive) {
    return { success: true, simulated: true, provider: 'smtp', otp };
  }

  const key = makeDedupeKey({ to: normEmail, type, subject, otp, text, dedupeKey });
  if (!allowDuplicate) {
    const existing = getRecentSuccess(key);
    if (existing) {
      console.info(`[Email Dedupe] Suppressed duplicate ${type} email to ${maskEmail(normEmail)}`);
      return { ...existing, deduplicated: true };
    }
    if (inFlightDispatches.has(key)) {
      return inFlightDispatches.get(key);
    }
  }

  const runDispatch = async () => {
    const cfg = getEmailConfig();

    if (!cfg.smtpConfigured) {
      const code = cfg.configErrorCode || 'EMAIL_NOT_CONFIGURED';
      const errMessage = cfg.configIssue ||
        'Gmail SMTP delivery service is not configured. Set EMAIL_HOST, EMAIL_PORT, EMAIL_USER, EMAIL_PASS, and EMAIL_FROM.';
      console.error(`[Email Error] Cannot send ${type} email to ${maskEmail(normEmail)}: ${code} (${errMessage})`);
      return {
        success: false,
        provider: 'unconfigured',
        code,
        error: errMessage
      };
    }

    let lastFailure = null;
    const maxAttempts = 2; // 1 initial attempt + 1 retry ONLY for transient socket drops / 4xx deferrals

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const result = await sendViaSmtp({ cfg, to: normEmail, subject, text, html });
        const payload = {
          success: true,
          provider: 'smtp',
          messageId: result.messageId
        };
        if (!allowDuplicate) recordSuccess(key, payload);
        console.info(`[Email] Delivered ${type} email via Gmail SMTP to ${maskEmail(normEmail)} (messageId=${result.messageId})`);
        return payload;
      } catch (err) {
        const classified = classifyEmailError(err, cfg);
        lastFailure = classified;
        console.error(`[Email Error] provider=smtp host=${cfg.smtpHost} port=${cfg.smtpPort} attempt=${attempt} to=${maskEmail(normEmail)} code=${classified.code}: ${classified.internalMessage}`);

        if (classified.isTimeout || classified.isConnRefused) {
          console.error(`👉 Hint: Outbound SMTP port ${cfg.smtpPort} to ${cfg.smtpHost} failed from this server (Render Free Tier blocks SMTP ports 25/465/587).`);
          resetTransporter();
        } else if (classified.isSocketDrop || classified.isTlsError) {
          resetTransporter();
        }

        if (!classified.isRetryable || attempt >= maxAttempts) {
          break;
        }
        await new Promise(r => setTimeout(r, 400 * attempt));
      }
    }

    return {
      success: false,
      provider: 'smtp',
      code: lastFailure?.code || 'EMAIL_DELIVERY_FAILED',
      error: lastFailure?.safeMessage || 'Failed to deliver verification email via Gmail SMTP. Please try again later.'
    };
  };

  const promise = runDispatch();
  if (!allowDuplicate) {
    inFlightDispatches.set(key, promise);
  }
  try {
    return await promise;
  } finally {
    if (!allowDuplicate) {
      inFlightDispatches.delete(key);
    }
  }
}

/**
 * Sends a 6-digit OTP for Forgot Password recovery.
 */
async function sendPasswordResetOtp(email, name, otp, options = {}) {
  const safeTextName = name || 'Student';
  const safeHtmlName = escapeHtml(safeTextName);
  const subject = `Your Notivexa Password Reset Code: ${otp}`;
  const text = `Hello ${safeTextName},\n\nYour 6-digit password reset code for Notivexa is: ${otp}\n\nThis code will expire in 10 minutes.\n\nIf you did not request a password reset, please ignore this email or contact support.\n\nBest regards,\nNotivexa Security Team`;

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 540px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
      <div style="text-align: center; margin-bottom: 20px;">
        <div style="display: inline-block; width: 48px; height: 48px; line-height: 48px; border-radius: 12px; background: linear-gradient(135deg, #4F46E5, #7C3AED); font-size: 24px; color: #ffffff;">📖</div>
        <h2 style="margin: 10px 0 4px; color: #0F172A; font-size: 22px;">Reset Your Password</h2>
        <p style="margin: 0; color: #64748B; font-size: 14px;">Notivexa Academic Security</p>
      </div>
      <div style="background: #F8FAFC; border-radius: 8px; padding: 18px; margin-bottom: 20px;">
        <p style="margin: 0 0 10px; color: #334155; font-size: 14px;">Hello <strong>${safeHtmlName}</strong>,</p>
        <p style="margin: 0 0 14px; color: #475569; font-size: 14px; line-height: 1.5;">We received a request to reset your password. Use the verification code below to set a new password:</p>
        <div style="text-align: center; margin: 20px 0;">
          <span style="display: inline-block; font-size: 32px; font-weight: 800; letter-spacing: 6px; padding: 12px 28px; background: #EEF2FF; color: #4F46E5; border-radius: 8px; border: 1px dashed #6366F1;">${escapeHtml(otp)}</span>
        </div>
        <p style="margin: 0; color: #64748B; font-size: 12.5px; text-align: center;">⏱️ This code will expire in <strong>10 minutes</strong>.</p>
      </div>
      <p style="margin: 0 0 12px; color: #94A3B8; font-size: 12px; line-height: 1.5;">If you did not request this code, you can safely ignore this email. Your password will remain unchanged.</p>
      <div style="border-top: 1px solid #E2E8F0; padding-top: 14px; font-size: 11px; color: #94A3B8; text-align: center;">
        &copy; ${new Date().getFullYear()} Notivexa. Intelligent Learning Platform.
      </div>
    </div>
  `;

  return sendEmail({ ...options, to: email, subject, text, html, otp, type: 'password_reset' });
}

/**
 * Sends a 6-digit OTP for Two-Factor Authentication (MFA).
 */
async function sendMfaOtp(email, name, otp, options = {}) {
  const safeTextName = name || 'Student';
  const safeHtmlName = escapeHtml(safeTextName);
  const subject = `Your Notivexa Login Verification Code: ${otp}`;
  const text = `Hello ${safeTextName},\n\nYour 2FA login verification code for Notivexa is: ${otp}\n\nThis code will expire in 5 minutes.\n\nBest regards,\nNotivexa Security Team`;

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 540px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
      <div style="text-align: center; margin-bottom: 20px;">
        <div style="display: inline-block; width: 48px; height: 48px; line-height: 48px; border-radius: 12px; background: linear-gradient(135deg, #10B981, #059669); font-size: 24px; color: #ffffff;">🛡️</div>
        <h2 style="margin: 10px 0 4px; color: #0F172A; font-size: 22px;">Two-Factor Authentication</h2>
        <p style="margin: 0; color: #64748B; font-size: 14px;">Confirm Your Sign-In Request</p>
      </div>
      <div style="background: #F8FAFC; border-radius: 8px; padding: 18px; margin-bottom: 20px;">
        <p style="margin: 0 0 10px; color: #334155; font-size: 14px;">Hello <strong>${safeHtmlName}</strong>,</p>
        <p style="margin: 0 0 14px; color: #475569; font-size: 14px; line-height: 1.5;">A login attempt was initiated for your Notivexa account. Enter this 6-digit security code to finish logging in:</p>
        <div style="text-align: center; margin: 20px 0;">
          <span style="display: inline-block; font-size: 32px; font-weight: 800; letter-spacing: 6px; padding: 12px 28px; background: #ECFDF5; color: #059669; border-radius: 8px; border: 1px dashed #10B981;">${escapeHtml(otp)}</span>
        </div>
        <p style="margin: 0; color: #64748B; font-size: 12.5px; text-align: center;">⏱️ This security code is valid for <strong>5 minutes</strong>.</p>
      </div>
      <p style="margin: 0 0 12px; color: #94A3B8; font-size: 12px; line-height: 1.5;">If this wasn't you, someone may know your password. We recommend changing your password immediately.</p>
      <div style="border-top: 1px solid #E2E8F0; padding-top: 14px; font-size: 11px; color: #94A3B8; text-align: center;">
        &copy; ${new Date().getFullYear()} Notivexa. Intelligent Learning Platform.
      </div>
    </div>
  `;

  return sendEmail({ ...options, to: email, subject, text, html, otp, type: 'mfa_login' });
}

/**
 * Sends a welcome confirmation email on signup.
 */
async function sendWelcomeEmail(email, name, options = {}) {
  const safeTextName = name || 'Scholar';
  const safeHtmlName = escapeHtml(safeTextName);
  const subject = 'Welcome to Notivexa — Your AI Academic Workspace';
  const text = `Hello ${safeTextName},\n\nWelcome to Notivexa! Your student account is ready. Upload textbooks, PDFs, or lecture notes to generate structured notes, practice exams, flashcards, and grounded tutoring.\n\nBest regards,\nNotivexa Team`;

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 540px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
      <div style="text-align: center; margin-bottom: 20px;">
        <div style="display: inline-block; width: 48px; height: 48px; line-height: 48px; border-radius: 12px; background: linear-gradient(135deg, #78A2D2, #355C8A); font-size: 24px; color: #ffffff;">📖</div>
        <h2 style="margin: 10px 0 4px; color: #0F172A; font-size: 22px;">Welcome to Notivexa</h2>
        <p style="margin: 0; color: #64748B; font-size: 14px;">Intelligent Academic Learning Platform</p>
      </div>
      <div style="background: #F8FAFC; border-radius: 8px; padding: 18px; margin-bottom: 20px;">
        <p style="margin: 0 0 10px; color: #334155; font-size: 14px;">Hello <strong>${safeHtmlName}</strong>,</p>
        <p style="margin: 0; color: #475569; font-size: 14px; line-height: 1.5;">Your Notivexa account has been created successfully. You can now upload textbooks and study notes to generate structured study guides, flashcards, question papers, and grounded AI tutoring.</p>
      </div>
      <div style="border-top: 1px solid #E2E8F0; padding-top: 14px; font-size: 11px; color: #94A3B8; text-align: center;">
        &copy; ${new Date().getFullYear()} Notivexa. Intelligent Learning Platform.
      </div>
    </div>
  `;

  return sendEmail({ ...options, to: email, subject, text, html, type: 'signup_welcome' });
}

module.exports = {
  sendEmail,
  sendPasswordResetOtp,
  sendMfaOtp,
  sendWelcomeEmail,
  verifyEmailTransport,
  resetTransporter,
  getEmailConfig,
  getEmailStatus,
  getProviderChain,
  getActiveProvider,
  classifyEmailError,
  isSmtpConfigured,
  isEmailConfigured,
  getRecentOtp: (email) => recentOtpStore.get((email || '').toLowerCase().trim()),
  clearDedupeCache: () => {
    recentDispatchCache.clear();
    inFlightDispatches.clear();
  }
};
