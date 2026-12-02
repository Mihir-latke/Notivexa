const crypto = require('crypto');
const axios = require('axios');
const nodemailer = require('nodemailer');

// In-memory store for recent OTP previews in automated tests
const recentOtpStore = new Map();

// Deduplication and in-flight coalescing maps to prevent duplicate emails
const DEDUPE_TTL_MS = 15 * 1000;
const DEDUPE_MAX_ENTRIES = 500;
const recentDispatchCache = new Map();
const inFlightDispatches = new Map();

// Singleton pooled SMTP transporter state
let cachedTransportState = {
  key: null,
  transporter: null,
  verified: false,
  lastVerifyAt: 0,
  lastVerifyError: null
};

const VERIFY_CACHE_TTL_MS = 60 * 1000;

function maskEmail(email) {
  if (!email || typeof email !== 'string' || !email.includes('@')) return String(email || '');
  const [local, domain] = email.split('@');
  if (local.length <= 2) return `${local[0] || '*'}***@${domain}`;
  return `${local[0]}${'*'.repeat(Math.min(6, local.length - 2))}${local[local.length - 1]}@${domain}`;
}

function isLocalSmtpHost(host) {
  if (!host || typeof host !== 'string') return false;
  const h = host.trim().toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '0.0.0.0' || h === '::1';
}

function parseFromHeader(rawFrom, fallbackEmail, defaultName = 'Notivexa Security') {
  const candidate = (rawFrom || '').trim();
  if (candidate) {
    const match = candidate.match(/^(?:"?([^"]*?)"?\s*)?<([^>\s]+@[^>\s]+)>$/);
    if (match) {
      return {
        raw: candidate,
        name: (match[1] || defaultName).trim(),
        email: match[2].trim()
      };
    }
    if (candidate.includes('@')) {
      return {
        raw: `"${defaultName}" <${candidate}>`,
        name: defaultName,
        email: candidate
      };
    }
  }
  const safeEmail = (fallbackEmail || '').trim();
  if (safeEmail && safeEmail.includes('@')) {
    return {
      raw: `"${defaultName}" <${safeEmail}>`,
      name: defaultName,
      email: safeEmail
    };
  }
  return { raw: '', name: defaultName, email: '' };
}

function resolveSmtpHost(explicitHost, explicitService, smtpUser) {
  if (explicitHost) return explicitHost;
  if (explicitService) {
    if (explicitService === 'gmail') return 'smtp.gmail.com';
    if (explicitService === 'outlook' || explicitService === 'hotmail') return 'smtp.office365.com';
    if (explicitService === 'yahoo') return 'smtp.mail.yahoo.com';
    return '';
  }
  const lowerUser = (smtpUser || '').toLowerCase();
  if (lowerUser.endsWith('@gmail.com') || lowerUser.endsWith('@googlemail.com')) return 'smtp.gmail.com';
  if (lowerUser.endsWith('@outlook.com') || lowerUser.endsWith('@hotmail.com') || lowerUser.endsWith('@live.com')) {
    return 'smtp.office365.com';
  }
  if (lowerUser.endsWith('@yahoo.com')) return 'smtp.mail.yahoo.com';
  if (lowerUser.endsWith('@zoho.com')) return 'smtp.zoho.com';
  return '';
}

const SIMPLE_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isPlaceholderSecret(val) {
  if (!val || typeof val !== 'string') return false;
  return /^(your_|replace_with|changeme|re_your|xkeysib-your|SG\.your)/i.test(val.trim());
}

function getEmailConfig() {
  const providerMode = (process.env.EMAIL_PROVIDER || 'auto').trim().toLowerCase();
  const rawBrevo = (process.env.BREVO_API_KEY || '').trim();
  const rawResend = (process.env.RESEND_API_KEY || '').trim();
  const rawSendgrid = (process.env.SENDGRID_API_KEY || '').trim();

  const brevoApiKey = isPlaceholderSecret(rawBrevo) ? '' : rawBrevo;
  const resendApiKey = isPlaceholderSecret(rawResend) ? '' : rawResend;
  const sendgridApiKey = isPlaceholderSecret(rawSendgrid) ? '' : rawSendgrid;

  const smtpUser = (process.env.SMTP_USER || '').trim();
  const smtpPass = (process.env.SMTP_PASS || '').trim();
  const smtpService = (process.env.SMTP_SERVICE || '').trim().toLowerCase();
  const explicitHost = (process.env.SMTP_HOST || '').trim();
  const smtpHost = resolveSmtpHost(explicitHost, smtpService, smtpUser);

  const parsedPort = parseInt(process.env.SMTP_PORT || '587', 10);
  const smtpPort = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 587;
  const smtpSecure = process.env.SMTP_SECURE !== undefined && process.env.SMTP_SECURE !== ''
    ? process.env.SMTP_SECURE === 'true'
    : smtpPort === 465;

  const isProd = process.env.NODE_ENV === 'production';
  const localHostBlocked = isProd && isLocalSmtpHost(smtpHost);
  const smtpConfigured = Boolean(smtpUser && smtpPass && (smtpHost || smtpService) && !localHostBlocked);

  const from = parseFromHeader(
    process.env.EMAIL_FROM || process.env.SMTP_FROM,
    smtpUser || process.env.SENDER_EMAIL
  );
  const hasFromAddress = Boolean(from.email && SIMPLE_EMAIL_REGEX.test(from.email));
  const hasHttpProviderKey = Boolean(brevoApiKey || resendApiKey || sendgridApiKey);
  const missingFromForApiProvider = Boolean(hasHttpProviderKey && !hasFromAddress);

  let configIssue = null;
  if (rawResend && isPlaceholderSecret(rawResend)) {
    configIssue = 'RESEND_API_KEY is still set to a placeholder value.';
  } else if (missingFromForApiProvider) {
    configIssue = 'EMAIL_FROM is missing or invalid. Set EMAIL_FROM (e.g. "Notivexa Security" <no-reply@yourdomain.com>) for HTTPS email delivery.';
  } else if (localHostBlocked && !hasHttpProviderKey) {
    configIssue = 'Localhost SMTP host is disallowed in production.';
  }

  return {
    providerMode,
    brevoApiKey,
    resendApiKey,
    sendgridApiKey,
    smtpUser,
    smtpPass,
    smtpService,
    smtpHost,
    smtpPort,
    smtpSecure,
    localHostBlocked,
    smtpConfigured,
    from,
    hasFromAddress,
    missingFromForApiProvider,
    configIssue
  };
}

function buildTransportKey(cfg) {
  return crypto.createHash('sha256').update(JSON.stringify({
    host: cfg.smtpHost,
    port: cfg.smtpPort,
    secure: cfg.smtpSecure,
    service: cfg.smtpService,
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
 * Returns a cached, pooled Nodemailer SMTP transporter configured with strict timeouts and TLS.
 * Never overrides explicit SMTP_HOST / SMTP_PORT with Nodemailer's port-465 'gmail' preset.
 */
function getTransporter(cfg = getEmailConfig()) {
  if (!cfg.smtpConfigured) {
    if (cfg.localHostBlocked) {
      console.error('[Email Config Error] Localhost SMTP_HOST is disallowed when NODE_ENV=production.');
    }
    return null;
  }

  const key = buildTransportKey(cfg);
  if (cachedTransportState.transporter && cachedTransportState.key === key) {
    return cachedTransportState.transporter;
  }

  resetTransporter();

  const rejectUnauthorized = process.env.SMTP_TLS_REJECT_UNAUTHORIZED !== 'false';
  const smtpFamily = parseInt(process.env.SMTP_FAMILY || '4', 10);
  const transportOptions = {
    pool: true,
    maxConnections: 3,
    maxMessages: 50,
    family: smtpFamily === 6 ? 6 : 4,
    auth: {
      user: cfg.smtpUser,
      pass: cfg.smtpPass
    },
    connectionTimeout: parseInt(process.env.SMTP_CONNECTION_TIMEOUT_MS || '10000', 10) || 10000,
    greetingTimeout: parseInt(process.env.SMTP_GREETING_TIMEOUT_MS || '10000', 10) || 10000,
    socketTimeout: parseInt(process.env.SMTP_SOCKET_TIMEOUT_MS || '15000', 10) || 15000,
    tls: {
      minVersion: 'TLSv1.2',
      rejectUnauthorized
    }
  };

  if (cfg.smtpHost) {
    transportOptions.host = cfg.smtpHost;
    transportOptions.port = cfg.smtpPort;
    transportOptions.secure = cfg.smtpSecure;
    if (!cfg.smtpSecure && cfg.smtpPort === 587) {
      transportOptions.requireTLS = true;
    }
  } else if (cfg.smtpService) {
    transportOptions.service = cfg.smtpService;
  }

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

function getEmailStatus(cfg = getEmailConfig()) {
  const configuredProviders = getProviderChain(cfg);
  return {
    configured: configuredProviders.length > 0,
    provider: configuredProviders[0] || 'unconfigured',
    configuredProviders,
    hasResendKey: Boolean(cfg.resendApiKey),
    hasFromAddress: Boolean(cfg.hasFromAddress),
    issue: cfg.configIssue || null
  };
}

function getProviderChain(cfg = getEmailConfig()) {
  const available = [];
  if (cfg.brevoApiKey && cfg.hasFromAddress) available.push('brevo');
  if (cfg.resendApiKey && cfg.hasFromAddress) available.push('resend');
  if (cfg.sendgridApiKey && cfg.hasFromAddress) available.push('sendgrid');
  if (cfg.smtpConfigured) available.push('smtp');

  if (cfg.providerMode && cfg.providerMode !== 'auto' && available.includes(cfg.providerMode)) {
    const others = available.filter(p => p !== cfg.providerMode);
    return [cfg.providerMode, ...others];
  }
  return available;
}

function isSmtpConfigured() {
  return getEmailConfig().smtpConfigured;
}

function isEmailConfigured() {
  return getProviderChain().length > 0;
}

function getActiveProvider() {
  const chain = getProviderChain();
  return chain.length > 0 ? chain[0] : 'unconfigured';
}

function classifyEmailError(err, provider) {
  const code = String(err?.code || err?.response?.data?.code || err?.response?.data?.name || '').toUpperCase();
  const httpStatus = err?.response?.status || err?.responseCode || 0;
  const responseMsg = String(err?.response?.data?.message || err?.response?.data?.error || '');
  const rawMsg = [err?.message || 'Email delivery error', responseMsg].filter(Boolean).join(' | ');

  const isAuth = (
    code === 'EAUTH' ||
    httpStatus === 401 ||
    httpStatus === 535 ||
    (httpStatus === 403 && !/domain|verified|sender|from/i.test(rawMsg)) ||
    /invalid login|username and password not accepted|authentication failed|unauthorized|invalid api key|api key is invalid/i.test(rawMsg)
  );

  const isSenderError = (
    !isAuth &&
    (httpStatus === 403 || httpStatus === 400 || httpStatus === 422) &&
    /domain is not verified|verify a domain|sender|from address|not verified|testing emails to your own email address/i.test(rawMsg)
  );

  const isRecipientError = (
    !isAuth &&
    !isSenderError &&
    (httpStatus === 400 || httpStatus === 422) &&
    /recipient|invalid.*email|to address|`to` field/i.test(rawMsg)
  );

  const isRateLimited = httpStatus === 429 || code === 'RATE_LIMIT_EXCEEDED';

  const isTimeout = (
    code === 'ETIMEDOUT' ||
    code === 'ESOCKET' ||
    code === 'ECONNABORTED' ||
    /timeout|timed out/i.test(rawMsg)
  );

  const isNetwork = (
    isTimeout ||
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'ENOTFOUND' ||
    code === 'EAI_AGAIN' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH'
  );

  const isTransient = !isAuth && !isSenderError && !isRecipientError && (isNetwork || isRateLimited || httpStatus >= 500);

  let safeMessage = 'Email delivery service is temporarily unavailable. Please try again shortly.';
  if (isAuth) {
    safeMessage = 'Email delivery service authentication failed. Please contact the administrator.';
  } else if (isSenderError) {
    safeMessage = 'Email sender address or domain is not verified with the mail provider. Check EMAIL_FROM configuration.';
  } else if (isRecipientError) {
    safeMessage = 'Recipient email address is invalid or rejected by the mail provider.';
  } else if (isRateLimited) {
    safeMessage = 'Email delivery rate limit reached temporarily. Please wait a moment and try again.';
  } else if (isTimeout || isNetwork) {
    safeMessage = 'Email delivery timed out while reaching the mail server. Please try again later.';
  }

  return {
    provider,
    code: code || (httpStatus ? `HTTP_${httpStatus}` : 'EMAIL_ERROR'),
    httpStatus,
    isAuth,
    isSenderError,
    isRecipientError,
    isRateLimited,
    isTimeout,
    isNetwork,
    isTransient,
    safeMessage,
    internalMessage: rawMsg
  };
}

/**
 * Verifies active email provider connectivity without leaking secrets.
 */
async function verifyEmailTransport({ force = false } = {}) {
  const cfg = getEmailConfig();
  const chain = getProviderChain(cfg);

  if (chain.length === 0) {
    return {
      ok: false,
      provider: 'none',
      error: cfg.configIssue ||
        'No email provider configured (set RESEND_API_KEY + EMAIL_FROM, BREVO_API_KEY, SENDGRID_API_KEY, or SMTP credentials).'
    };
  }

  const primary = chain[0];
  if (primary !== 'smtp') {
    return {
      ok: true,
      provider: primary,
      mode: 'https_api',
      senderConfigured: Boolean(cfg.from.email)
    };
  }

  const transporter = getTransporter(cfg);
  if (!transporter) {
    return { ok: false, provider: 'smtp', error: 'SMTP transport could not be initialized.' };
  }

  const now = Date.now();
  if (!force && cachedTransportState.lastVerifyAt && (now - cachedTransportState.lastVerifyAt) < VERIFY_CACHE_TTL_MS) {
    return {
      ok: cachedTransportState.verified,
      provider: 'smtp',
      cached: true,
      error: cachedTransportState.lastVerifyError
    };
  }

  try {
    await transporter.verify();
    cachedTransportState.verified = true;
    cachedTransportState.lastVerifyAt = Date.now();
    cachedTransportState.lastVerifyError = null;
    console.info(`[Email Verify] SMTP transport ready (${cfg.smtpHost}:${cfg.smtpPort}, secure=${cfg.smtpSecure})`);
    return { ok: true, provider: 'smtp', host: cfg.smtpHost, port: cfg.smtpPort };
  } catch (err) {
    const info = classifyEmailError(err, 'smtp');
    cachedTransportState.verified = false;
    cachedTransportState.lastVerifyAt = Date.now();
    cachedTransportState.lastVerifyError = info.safeMessage;
    console.error(`[Email Verify Error] provider=smtp host=${cfg.smtpHost} port=${cfg.smtpPort} code=${info.code}: ${info.internalMessage}`);
    if (info.isTimeout) {
      console.error('👉 Hint: Cloud hosts like Render Free Tier block outbound SMTP ports 25/465/587. Configure BREVO_API_KEY, RESEND_API_KEY, or SENDGRID_API_KEY for HTTPS (port 443) delivery.');
    }
    return { ok: false, provider: 'smtp', code: info.code, error: info.safeMessage };
  }
}

async function sendViaBrevo({ cfg, to, subject, text, html }) {
  const res = await axios.post(
    'https://api.brevo.com/v3/smtp/email',
    {
      sender: { name: cfg.from.name, email: cfg.from.email },
      to: [{ email: to }],
      subject,
      htmlContent: html,
      textContent: text
    },
    {
      headers: {
        'api-key': cfg.brevoApiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      timeout: 12000
    }
  );
  return { messageId: res.data?.messageId || `brevo_${Date.now()}`, provider: 'brevo' };
}

async function sendViaResend({ cfg, to, subject, text, html }) {
  const res = await axios.post(
    'https://api.resend.com/emails',
    {
      from: cfg.from.raw || cfg.from.email,
      to: [to],
      subject,
      html,
      text
    },
    {
      headers: {
        Authorization: `Bearer ${cfg.resendApiKey}`,
        'Content-Type': 'application/json',
        'User-Agent': 'Notivexa/2.0'
      },
      timeout: 12000
    }
  );
  return { messageId: res.data?.id || `resend_${Date.now()}`, provider: 'resend' };
}

async function sendViaSendGrid({ cfg, to, subject, text, html }) {
  const res = await axios.post(
    'https://api.sendgrid.com/v3/mail/send',
    {
      personalizations: [{ to: [{ email: to }] }],
      from: { email: cfg.from.email, name: cfg.from.name },
      subject,
      content: [
        { type: 'text/plain', value: text || subject },
        ...(html ? [{ type: 'text/html', value: html }] : [])
      ]
    },
    {
      headers: {
        Authorization: `Bearer ${cfg.sendgridApiKey}`,
        'Content-Type': 'application/json'
      },
      timeout: 12000
    }
  );
  return { messageId: res.headers?.['x-message-id'] || `sendgrid_${Date.now()}`, provider: 'sendgrid' };
}

async function sendViaSmtp({ cfg, to, subject, text, html }) {
  const transporter = getTransporter(cfg);
  if (!transporter) {
    const err = new Error('SMTP transport unavailable');
    err.code = 'ECONFIG';
    throw err;
  }
  const info = await transporter.sendMail({
    from: cfg.from.raw || cfg.smtpUser,
    to,
    subject,
    text,
    html
  });
  return { messageId: info?.messageId || `smtp_${Date.now()}`, provider: 'smtp' };
}

async function dispatchWithProvider(provider, payload) {
  if (provider === 'brevo') return sendViaBrevo(payload);
  if (provider === 'resend') return sendViaResend(payload);
  if (provider === 'sendgrid') return sendViaSendGrid(payload);
  if (provider === 'smtp') return sendViaSmtp(payload);
  throw new Error(`Unsupported email provider: ${provider}`);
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
 * Dispatches an email directly to the recipient's inbox using configured HTTPS API or pooled SMTP.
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
    return { success: true, simulated: true, otp };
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
    const providers = getProviderChain(cfg);

    if (providers.length === 0) {
      const code = cfg.missingFromForApiProvider ? 'EMAIL_FROM_MISSING' : 'EMAIL_NOT_CONFIGURED';
      const errMessage = cfg.configIssue ||
        'Email delivery service is not configured. Please set RESEND_API_KEY and EMAIL_FROM (or BREVO_API_KEY, SENDGRID_API_KEY, or SMTP credentials).';
      console.error(`[Email Error] Cannot send ${type} email to ${maskEmail(normEmail)}: ${code} (${errMessage})`);
      return {
        success: false,
        code,
        error: errMessage
      };
    }

    let lastFailure = null;
    const strictSingleProvider = process.env.EMAIL_STRICT_PROVIDER === 'true';
    const tryProviders = strictSingleProvider ? [providers[0]] : providers;

    for (const provider of tryProviders) {
      const maxAttempts = 2; // 1 initial attempt + 1 safe retry on transient errors only
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const result = await dispatchWithProvider(provider, { cfg, to: normEmail, subject, text, html });
          const payload = {
            success: true,
            provider: result.provider,
            messageId: result.messageId
          };
          if (!allowDuplicate) recordSuccess(key, payload);
          console.info(`[Email] Delivered ${type} email via ${result.provider} to ${maskEmail(normEmail)} (messageId=${result.messageId})`);
          return payload;
        } catch (err) {
          const classified = classifyEmailError(err, provider);
          lastFailure = classified;
          console.error(`[Email Error] provider=${provider} attempt=${attempt} to=${maskEmail(normEmail)} code=${classified.code}: ${classified.internalMessage}`);
          if (provider === 'smtp' && classified.isTimeout) {
            console.error('👉 Hint: Outbound SMTP ports (25/465/587) may be blocked by host firewall (e.g. Render Free Tier). Configure BREVO_API_KEY, RESEND_API_KEY, or SENDGRID_API_KEY for HTTPS (port 443) delivery.');
            // Reset pooled socket cleanly after timeout/socket error
            resetTransporter();
          }

          if (!classified.isTransient || attempt >= maxAttempts) {
            break;
          }
          await new Promise(r => setTimeout(r, 600 * attempt));
        }
      }
      // If auth failed on explicitly requested sole provider, stop cleanly
      if (lastFailure && lastFailure.isAuth && strictSingleProvider) {
        break;
      }
    }

    return {
      success: false,
      code: lastFailure?.code || 'EMAIL_DELIVERY_FAILED',
      error: lastFailure?.safeMessage || 'Failed to deliver verification email. Please try again later.'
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
  const subject = `Your Notivexa Password Reset Code: ${otp}`;
  const text = `Hello ${name || 'Student'},\n\nYour 6-digit password reset code for Notivexa is: ${otp}\n\nThis code will expire in 10 minutes.\n\nIf you did not request a password reset, please ignore this email or contact support.\n\nBest regards,\nNotivexa Security Team`;

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 540px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
      <div style="text-align: center; margin-bottom: 20px;">
        <div style="display: inline-block; width: 48px; height: 48px; line-height: 48px; border-radius: 12px; background: linear-gradient(135deg, #4F46E5, #7C3AED); font-size: 24px; color: #ffffff;">📖</div>
        <h2 style="margin: 10px 0 4px; color: #0F172A; font-size: 22px;">Reset Your Password</h2>
        <p style="margin: 0; color: #64748B; font-size: 14px;">Notivexa Academic Security</p>
      </div>
      <div style="background: #F8FAFC; border-radius: 8px; padding: 18px; margin-bottom: 20px;">
        <p style="margin: 0 0 10px; color: #334155; font-size: 14px;">Hello <strong>${name || 'Student'}</strong>,</p>
        <p style="margin: 0 0 14px; color: #475569; font-size: 14px; line-height: 1.5;">We received a request to reset your password. Use the verification code below to set a new password:</p>
        <div style="text-align: center; margin: 20px 0;">
          <span style="display: inline-block; font-size: 32px; font-weight: 800; letter-spacing: 6px; padding: 12px 28px; background: #EEF2FF; color: #4F46E5; border-radius: 8px; border: 1px dashed #6366F1;">${otp}</span>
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
  const subject = `Your Notivexa Login Verification Code: ${otp}`;
  const text = `Hello ${name || 'Student'},\n\nYour 2FA login verification code for Notivexa is: ${otp}\n\nThis code will expire in 5 minutes.\n\nBest regards,\nNotivexa Security Team`;

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 540px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
      <div style="text-align: center; margin-bottom: 20px;">
        <div style="display: inline-block; width: 48px; height: 48px; line-height: 48px; border-radius: 12px; background: linear-gradient(135deg, #10B981, #059669); font-size: 24px; color: #ffffff;">🛡️</div>
        <h2 style="margin: 10px 0 4px; color: #0F172A; font-size: 22px;">Two-Factor Authentication</h2>
        <p style="margin: 0; color: #64748B; font-size: 14px;">Confirm Your Sign-In Request</p>
      </div>
      <div style="background: #F8FAFC; border-radius: 8px; padding: 18px; margin-bottom: 20px;">
        <p style="margin: 0 0 10px; color: #334155; font-size: 14px;">Hello <strong>${name || 'Student'}</strong>,</p>
        <p style="margin: 0 0 14px; color: #475569; font-size: 14px; line-height: 1.5;">A login attempt was initiated for your Notivexa account. Enter this 6-digit security code to finish logging in:</p>
        <div style="text-align: center; margin: 20px 0;">
          <span style="display: inline-block; font-size: 32px; font-weight: 800; letter-spacing: 6px; padding: 12px 28px; background: #ECFDF5; color: #059669; border-radius: 8px; border: 1px dashed #10B981;">${otp}</span>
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
  const safeName = name || 'Scholar';
  const subject = 'Welcome to Notivexa — Your AI Academic Workspace';
  const text = `Hello ${safeName},\n\nWelcome to Notivexa! Your student account is ready. Upload textbooks, PDFs, or lecture notes to generate structured notes, practice exams, flashcards, and grounded tutoring.\n\nBest regards,\nNotivexa Team`;

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 540px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 12px; background: #ffffff;">
      <div style="text-align: center; margin-bottom: 20px;">
        <div style="display: inline-block; width: 48px; height: 48px; line-height: 48px; border-radius: 12px; background: linear-gradient(135deg, #78A2D2, #355C8A); font-size: 24px; color: #ffffff;">📖</div>
        <h2 style="margin: 10px 0 4px; color: #0F172A; font-size: 22px;">Welcome to Notivexa</h2>
        <p style="margin: 0; color: #64748B; font-size: 14px;">Intelligent Academic Learning Platform</p>
      </div>
      <div style="background: #F8FAFC; border-radius: 8px; padding: 18px; margin-bottom: 20px;">
        <p style="margin: 0 0 10px; color: #334155; font-size: 14px;">Hello <strong>${safeName}</strong>,</p>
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
  isSmtpConfigured,
  isEmailConfigured,
  getRecentOtp: (email) => recentOtpStore.get((email || '').toLowerCase().trim()),
  clearDedupeCache: () => {
    recentDispatchCache.clear();
    inFlightDispatches.clear();
  }
};
