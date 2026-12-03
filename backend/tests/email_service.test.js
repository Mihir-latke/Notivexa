/**
 * email_service.test.js
 * Comprehensive Gmail SMTP-Only Transactional Email & Auth Security Test Suite
 */
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test_secret_for_automated_testing_32chars_long';
process.env.ALLOW_DEMO_MODE = 'true';
jest.setTimeout(30000);

const axios = require('axios');
const nodemailer = require('nodemailer');
const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../server');
const emailService = require('../services/emailService');
const { User } = require('../models');

const ENV_KEYS = [
  'EMAIL_HOST',
  'EMAIL_PORT',
  'EMAIL_SECURE',
  'EMAIL_USER',
  'EMAIL_PASS',
  'EMAIL_FROM',
  'EMAIL_PROVIDER',
  'EMAIL_STRICT_PROVIDER',
  'BREVO_API_KEY',
  'RESEND_API_KEY',
  'SENDGRID_API_KEY',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_SECURE',
  'SMTP_USER',
  'SMTP_PASS',
  'SMTP_FROM',
  'SMTP_SERVICE',
  'SENDER_EMAIL',
  'SMTP_CONNECTION_TIMEOUT_MS',
  'SMTP_GREETING_TIMEOUT_MS',
  'SMTP_SOCKET_TIMEOUT_MS',
  'NODE_ENV'
];

function snapshotEnv() {
  const snap = {};
  for (const k of ENV_KEYS) snap[k] = process.env[k];
  return snap;
}

function restoreEnv(snap) {
  for (const k of ENV_KEYS) {
    if (snap[k] === undefined) delete process.env[k];
    else process.env[k] = snap[k];
  }
  emailService.resetTransporter();
  emailService.clearDedupeCache();
}

function clearEmailEnv() {
  for (const k of ENV_KEYS) {
    if (k !== 'NODE_ENV') delete process.env[k];
  }
}

function configureValidGmailEnv(overrides = {}) {
  process.env.EMAIL_HOST = 'smtp.gmail.com';
  process.env.EMAIL_PORT = '587';
  process.env.EMAIL_SECURE = 'false';
  process.env.EMAIL_USER = 'notivexahelp@gmail.com';
  process.env.EMAIL_PASS = 'abcdefghijklmnop';
  process.env.EMAIL_FROM = '"Notivexa Security" <notivexahelp@gmail.com>';
  Object.assign(process.env, overrides);
}

describe('Notivexa Gmail SMTP-Only Email Infrastructure Suite', () => {
  let savedEnv;

  beforeEach(() => {
    savedEnv = snapshotEnv();
    clearEmailEnv();
    emailService.resetTransporter();
    emailService.clearDedupeCache();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    restoreEnv(savedEnv);
  });

  it('1. Builds pooled Gmail SMTP transport (smtp.gmail.com:587 STARTTLS) with bounded timeouts', async () => {
    configureValidGmailEnv();

    const verifyMock = jest.fn().mockResolvedValue(true);
    const sendMailMock = jest.fn().mockResolvedValue({ messageId: '<gmail-1@smtp.gmail.com>' });
    const createTransportSpy = jest.spyOn(nodemailer, 'createTransport').mockReturnValue({
      verify: verifyMock,
      sendMail: sendMailMock,
      close: jest.fn()
    });

    const v1 = await emailService.verifyEmailTransport();
    const v2 = await emailService.verifyEmailTransport();

    expect(v1.ok).toBe(true);
    expect(v1.provider).toBe('smtp');
    expect(v1.host).toBe('smtp.gmail.com');
    expect(v1.port).toBe(587);
    expect(v1.requireTLS).toBe(true);
    expect(v2.cached).toBe(true);
    expect(verifyMock).toHaveBeenCalledTimes(1);

    const opts = createTransportSpy.mock.calls[0][0];
    expect(opts.host).toBe('smtp.gmail.com');
    expect(opts.port).toBe(587);
    expect(opts.secure).toBe(false);
    expect(opts.requireTLS).toBe(true);
    expect(opts.pool).toBe(true);
    expect(opts.auth).toEqual({
      user: 'notivexahelp@gmail.com',
      pass: 'abcdefghijklmnop'
    });
    expect(opts.connectionTimeout).toBe(10000);
    expect(opts.greetingTimeout).toBe(10000);
    expect(opts.socketTimeout).toBe(15000);
    expect(opts.tls.minVersion).toBe('TLSv1.2');
    expect(opts.tls.servername).toBe('smtp.gmail.com');
  });

  it('2. Defaults host to smtp.gmail.com:587 and supports legacy SMTP_* fallback variables', () => {
    process.env.SMTP_USER = 'notivexahelp@gmail.com';
    process.env.SMTP_PASS = 'abcdefghijklmnop';

    const cfg = emailService.getEmailConfig();
    expect(cfg.smtpConfigured).toBe(true);
    expect(cfg.smtpHost).toBe('smtp.gmail.com');
    expect(cfg.smtpPort).toBe(587);
    expect(cfg.smtpSecure).toBe(false);
    expect(cfg.requireTLS).toBe(true);
    expect(cfg.from.raw).toBe('"Notivexa Security" <notivexahelp@gmail.com>');
    expect(cfg.from.email).toBe('notivexahelp@gmail.com');
  });

  it('3. Completely ignores legacy Resend, Brevo, SendGrid, and EMAIL_PROVIDER overrides', async () => {
    process.env.RESEND_API_KEY = 're_legacy_ignored';
    process.env.BREVO_API_KEY = 'xkeysib-legacy-ignored';
    process.env.SENDGRID_API_KEY = 'SG.legacy-ignored';
    process.env.EMAIL_PROVIDER = 'resend';
    process.env.EMAIL_FROM = '"Notivexa Security" <onboarding@resend.dev>';

    // Without Gmail credentials, third-party keys must NOT activate email delivery
    expect(emailService.isEmailConfigured()).toBe(false);
    expect(emailService.getActiveProvider()).toBe('unconfigured');
    expect(emailService.getProviderChain()).toEqual([]);

    const status = emailService.getEmailStatus();
    expect(status.configured).toBe(false);
    expect(status.provider).toBe('unconfigured');
    expect(status).not.toHaveProperty('hasResendKey');

    const postSpy = jest.spyOn(axios, 'post');
    const unconfiguredSend = await emailService.sendMfaOtp('student@college.edu', 'Aryan', '123456', { forceLive: true });
    expect(unconfiguredSend.success).toBe(false);
    expect(unconfiguredSend.code).toBe('EMAIL_NOT_CONFIGURED');
    expect(postSpy).not.toHaveBeenCalled();

    // Even when Resend/Brevo keys remain set in environment, configured Gmail uses SMTP exclusively
    configureValidGmailEnv({
      RESEND_API_KEY: 're_still_ignored',
      BREVO_API_KEY: 'xkeysib-still-ignored',
      EMAIL_PROVIDER: 'resend'
    });
    expect(emailService.getActiveProvider()).toBe('smtp');
    expect(emailService.getProviderChain()).toEqual(['smtp']);

    const sendMailMock = jest.fn().mockResolvedValue({ messageId: '<gmail-only-msg>' });
    jest.spyOn(nodemailer, 'createTransport').mockReturnValue({
      verify: jest.fn().mockResolvedValue(true),
      sendMail: sendMailMock,
      close: jest.fn()
    });

    const res = await emailService.sendMfaOtp('student@college.edu', 'Aryan', '654321', { forceLive: true });
    expect(res.success).toBe(true);
    expect(res.provider).toBe('smtp');
    expect(sendMailMock).toHaveBeenCalledTimes(1);
    expect(postSpy).not.toHaveBeenCalled();
  });

  it('4. Enforces matched Gmail sender identity and rejects mismatched or invalid EMAIL_FROM', async () => {
    configureValidGmailEnv({
      EMAIL_FROM: '"Spoofed" <onboarding@resend.dev>'
    });

    const createTransportSpy = jest.spyOn(nodemailer, 'createTransport');
    const status = emailService.getEmailStatus();
    expect(status.configured).toBe(false);
    expect(status.senderConfigured).toBe(false);
    expect(status.issue).toMatch(/must match authenticated/i);

    const res = await emailService.sendMfaOtp('user@college.edu', 'Riya', '111222', { forceLive: true });
    expect(res.success).toBe(false);
    expect(res.code).toBe('INVALID_SENDER');
    expect(createTransportSpy).not.toHaveBeenCalled();
  });

  it('5. Sends signup welcome, MFA OTP, and password reset emails strictly with Notivexa Security sender & escaped HTML', async () => {
    configureValidGmailEnv();
    const sendMailMock = jest.fn().mockResolvedValue({ messageId: '<gmail-ok@gmail.com>' });
    jest.spyOn(nodemailer, 'createTransport').mockReturnValue({
      verify: jest.fn().mockResolvedValue(true),
      sendMail: sendMailMock,
      close: jest.fn()
    });

    const welcomeRes = await emailService.sendWelcomeEmail('newuser@edu.org', 'Aarav <Script>', { forceLive: true });
    expect(welcomeRes.success).toBe(true);
    expect(welcomeRes.provider).toBe('smtp');
    expect(sendMailMock.mock.calls[0][0].from).toBe('"Notivexa Security" <notivexahelp@gmail.com>');
    expect(sendMailMock.mock.calls[0][0].replyTo).toBe('notivexahelp@gmail.com');
    expect(sendMailMock.mock.calls[0][0].html).toContain('Aarav &lt;Script&gt;');
    expect(sendMailMock.mock.calls[0][0].html).not.toContain('<Script>');

    const mfaRes = await emailService.sendMfaOtp('user@edu.org', 'Meera', '482910', { forceLive: true });
    expect(mfaRes.success).toBe(true);
    expect(sendMailMock.mock.calls[1][0].subject).toContain('482910');
    expect(sendMailMock.mock.calls[1][0].html).toContain('482910');

    const resetRes = await emailService.sendPasswordResetOtp('user@edu.org', 'Riya', '193847', { forceLive: true });
    expect(resetRes.success).toBe(true);
    expect(sendMailMock.mock.calls[2][0].subject).toContain('193847');
    expect(sendMailMock.mock.calls[2][0].text).toContain('10 minutes');
  });

  it('6. Coalesces concurrent dispatches and suppresses duplicate OTP emails within dedupe window', async () => {
    configureValidGmailEnv();
    let releaseSend;
    const gate = new Promise(resolve => { releaseSend = resolve; });
    const sendMailMock = jest.fn().mockImplementation(async () => {
      await gate;
      return { messageId: '<dedupe-gmail-1>' };
    });
    jest.spyOn(nodemailer, 'createTransport').mockReturnValue({
      verify: jest.fn().mockResolvedValue(true),
      sendMail: sendMailMock,
      close: jest.fn()
    });

    const p1 = emailService.sendMfaOtp('dup@edu.org', 'Sam', '123987', { forceLive: true });
    const p2 = emailService.sendMfaOtp('dup@edu.org', 'Sam', '123987', { forceLive: true });
    releaseSend();

    const [r1, r2] = await Promise.all([p1, p2]);
    const r3 = await emailService.sendMfaOtp('dup@edu.org', 'Sam', '123987', { forceLive: true });

    expect(r1.success).toBe(true);
    expect(r2.success).toBe(true);
    expect(r3.success).toBe(true);
    expect(r3.deduplicated).toBe(true);
    expect(sendMailMock).toHaveBeenCalledTimes(1);
  });

  it('7. Rejects missing or placeholder credentials cleanly before invoking SMTP', async () => {
    process.env.EMAIL_HOST = 'smtp.gmail.com';
    process.env.EMAIL_PORT = '587';
    process.env.EMAIL_USER = 'notivexahelp@gmail.com';
    process.env.EMAIL_PASS = 'YOUR_GOOGLE_APP_PASSWORD';

    const createTransportSpy = jest.spyOn(nodemailer, 'createTransport');
    const missingPassRes = await emailService.sendMfaOtp('a@edu.org', 'A', '100001', { forceLive: true });
    expect(missingPassRes.success).toBe(false);
    expect(missingPassRes.code).toBe('EMAIL_NOT_CONFIGURED');
    expect(missingPassRes.error).toMatch(/placeholder/i);
    expect(createTransportSpy).not.toHaveBeenCalled();
  });

  it('8. Fails fast without retries on EAUTH (535) and Gmail restriction (534) while never leaking passwords', async () => {
    const secretPass = 'supersecretapppass16';
    configureValidGmailEnv({ EMAIL_PASS: secretPass });

    const authErr = new Error(`Invalid login: 535-5.7.8 Username and Password not accepted (${secretPass})`);
    authErr.code = 'EAUTH';
    authErr.responseCode = 535;
    const sendMailMock = jest.fn().mockRejectedValueOnce(authErr);
    jest.spyOn(nodemailer, 'createTransport').mockReturnValue({
      verify: jest.fn().mockResolvedValue(true),
      sendMail: sendMailMock,
      close: jest.fn()
    });

    const rAuth = await emailService.sendMfaOtp('a@edu.org', 'A', '111000', { forceLive: true });
    expect(rAuth.success).toBe(false);
    expect(rAuth.code).toBe('EAUTH');
    expect(rAuth.error).toMatch(/authentication failed/i);
    expect(rAuth.error).not.toContain(secretPass);
    expect(sendMailMock).toHaveBeenCalledTimes(1);

    // Gmail 534 Application-specific password / security block also fails in 1 attempt
    const gmailBlockErr = new Error('534-5.7.14 Application-specific password required');
    gmailBlockErr.responseCode = 534;
    sendMailMock.mockRejectedValueOnce(gmailBlockErr);

    const r534 = await emailService.sendPasswordResetOtp('b@edu.org', 'B', '222000', { forceLive: true });
    expect(r534.success).toBe(false);
    expect(r534.code).toBe('EAUTH');
    expect(r534.error).toMatch(/app password|security/i);
    expect(sendMailMock).toHaveBeenCalledTimes(2);
  });

  it('9. Classifies ETIMEDOUT, ECONNECTION/ECONNREFUSED, ENOTFOUND, STARTTLS/TLS failures, and retries ECONNRESET once safely', async () => {
    configureValidGmailEnv();
    const sendMailMock = jest.fn();
    const closeMock = jest.fn();
    jest.spyOn(nodemailer, 'createTransport').mockReturnValue({
      verify: jest.fn().mockResolvedValue(true),
      sendMail: sendMailMock,
      close: closeMock
    });

    // ETIMEDOUT must fail immediately on attempt 1 (avoids double 10s stall on firewall-blocked hosts)
    const timeoutErr = Object.assign(new Error('Connection timeout'), { code: 'ETIMEDOUT' });
    sendMailMock.mockRejectedValueOnce(timeoutErr);
    const rTimeout = await emailService.sendMfaOtp('t1@edu.org', 'T1', '101010', { forceLive: true });
    expect(rTimeout.success).toBe(false);
    expect(rTimeout.code).toBe('ETIMEDOUT');
    expect(rTimeout.error).toMatch(/timed out|unable to connect/i);
    expect(sendMailMock).toHaveBeenCalledTimes(1);

    // ECONNREFUSED fails immediately on attempt 1
    const refusedErr = Object.assign(new Error('connect ECONNREFUSED 142.250.1.108:587'), { code: 'ECONNREFUSED' });
    sendMailMock.mockRejectedValueOnce(refusedErr);
    const rRefused = await emailService.sendMfaOtp('t2@edu.org', 'T2', '202020', { forceLive: true });
    expect(rRefused.success).toBe(false);
    expect(rRefused.code).toBe('ECONNREFUSED');
    expect(sendMailMock).toHaveBeenCalledTimes(2);

    // ENOTFOUND DNS failure fails immediately
    const dnsErr = Object.assign(new Error('getaddrinfo ENOTFOUND smtp.gmail.com'), { code: 'ENOTFOUND' });
    sendMailMock.mockRejectedValueOnce(dnsErr);
    const rDns = await emailService.sendMfaOtp('t3@edu.org', 'T3', '303030', { forceLive: true });
    expect(rDns.success).toBe(false);
    expect(rDns.code).toBe('ENOTFOUND');
    expect(rDns.error).toMatch(/resolve/i);
    expect(sendMailMock).toHaveBeenCalledTimes(3);

    // STARTTLS / TLS handshake failure fails immediately with ETLS
    const tlsErr = Object.assign(new Error('1406:error:wrong version number:STARTTLS failure'), { code: 'ESOCKET' });
    sendMailMock.mockRejectedValueOnce(tlsErr);
    const rTls = await emailService.sendMfaOtp('t4@edu.org', 'T4', '404040', { forceLive: true });
    expect(rTls.success).toBe(false);
    expect(rTls.code).toBe('ETLS');
    expect(rTls.error).toMatch(/TLS\/STARTTLS/i);
    expect(sendMailMock).toHaveBeenCalledTimes(4);

    // Mid-session ECONNRESET safely retries once and recovers
    const resetErr = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    sendMailMock
      .mockRejectedValueOnce(resetErr)
      .mockResolvedValueOnce({ messageId: '<recovered-after-reset>' });
    const rReset = await emailService.sendMfaOtp('t5@edu.org', 'T5', '505050', { forceLive: true });
    expect(rReset.success).toBe(true);
    expect(rReset.messageId).toBe('<recovered-after-reset>');
    expect(sendMailMock).toHaveBeenCalledTimes(6);

    // Gmail daily quota (554) & invalid recipient handled accurately
    const quotaErr = Object.assign(new Error('554 5.4.5 Daily user sending limit exceeded.'), { responseCode: 554 });
    sendMailMock.mockRejectedValueOnce(quotaErr);
    const rQuota = await emailService.sendMfaOtp('t6@edu.org', 'T6', '606060', { forceLive: true });
    expect(rQuota.success).toBe(false);
    expect(rQuota.error).toMatch(/limit reached/i);

    const rBadTo = await emailService.sendEmail({ to: 'bad-email', subject: 'x', text: 'y', forceLive: true });
    expect(rBadTo.success).toBe(false);
    expect(rBadTo.code).toBe('INVALID_RECIPIENT');
  });

  it('10. Rejects localhost SMTP in production and validates live vs failed MFA login HTTP 503 rollback', async () => {
    const origEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    process.env.EMAIL_HOST = '127.0.0.1';
    process.env.EMAIL_PORT = '1025';
    process.env.EMAIL_USER = 'dev@localhost';
    process.env.EMAIL_PASS = 'devpass';
    process.env.EMAIL_FROM = '"Dev" <dev@localhost>';

    const verifyLocal = await emailService.verifyEmailTransport({ force: true });
    expect(verifyLocal.ok).toBe(false);
    expect(verifyLocal.error).toMatch(/localhost/i);

    // Clear SMTP in test env, create user with MFA enabled, then simulate failed & succeeded production login
    process.env.NODE_ENV = 'test';
    clearEmailEnv();
    const email = `mfa_smtp_only_${Date.now()}@notivexa.test`;
    const password = 'StrongPassword88!';

    const regRes = await request(app).post('/api/auth/register').send({
      name: 'Gmail SMTP User',
      email,
      password
    });
    expect(regRes.status).toBe(201);
    const token = regRes.body.token;

    await request(app)
      .post('/api/auth/mfa/toggle')
      .set('Authorization', `Bearer ${token}`)
      .send({ enabled: true })
      .expect(200);

    process.env.NODE_ENV = 'production';
    try {
      // Case A: Unconfigured in production -> 503 + OTP rolled back
      const failRes = await request(app).post('/api/auth/login').send({ email, password });
      expect(failRes.status).toBe(503);
      expect(failRes.body.token).toBeUndefined();
      expect(failRes.body.tempToken).toBeUndefined();

      if (mongoose.connection.readyState === 1) {
        const dbUser = await User.findOne({ email }).select('+mfaOtp');
        expect(dbUser.mfaOtp).toBeUndefined();
      }

      // Case B: Configured Gmail SMTP succeeds -> mfaRequired: true, OTP delivered via SMTP, no JWT issued yet
      configureValidGmailEnv();
      const sendMailMock = jest.fn().mockResolvedValue({ messageId: '<live-mfa-otp>' });
      jest.spyOn(nodemailer, 'createTransport').mockReturnValue({
        verify: jest.fn().mockResolvedValue(true),
        sendMail: sendMailMock,
        close: jest.fn()
      });

      const okMfa = await request(app).post('/api/auth/login').send({ email, password });
      expect(okMfa.status).toBe(200);
      expect(okMfa.body.mfaRequired).toBe(true);
      expect(okMfa.body.tempToken).toBeDefined();
      expect(okMfa.body.token).toBeUndefined();
      expect(sendMailMock).toHaveBeenCalledTimes(1);
    } finally {
      process.env.NODE_ENV = origEnv;
    }
  });

  it('11. Production /api/health and /api/setup expose safe Gmail SMTP metadata without exposing secrets or Resend flags', async () => {
    configureValidGmailEnv({ EMAIL_PASS: 'topsecretapppassword' });

    const healthRes = await request(app).get('/api/health').expect(200);
    expect(healthRes.body.email).toEqual(expect.objectContaining({
      configured: true,
      provider: 'smtp',
      transportMode: 'gmail_smtp',
      host: 'smtp.gmail.com',
      port: 587,
      senderConfigured: true,
      issue: null
    }));
    expect(JSON.stringify(healthRes.body)).not.toContain('topsecretapppassword');
    expect(healthRes.body.email).not.toHaveProperty('hasResendKey');

    const setupRes = await request(app).get('/api/setup').expect(200);
    expect(setupRes.body.email).toEqual(expect.objectContaining({
      configured: true,
      provider: 'smtp',
      transportMode: 'gmail_smtp',
      senderConfigured: true
    }));
    expect(setupRes.body.email).not.toHaveProperty('hasResendKey');
    expect(JSON.stringify(setupRes.body)).not.toContain('topsecretapppassword');
  });

  it('12. /api/auth/forgot-password rolls back OTP on SMTP failure and diagnostic tool masks secrets', async () => {
    const email = `reset_smtp_${Date.now()}@notivexa.test`;
    const password = 'StrongPassword88!';
    await request(app).post('/api/auth/register').send({
      name: 'Reset SMTP User',
      email,
      password
    }).expect(201);

    const origEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      // Blocked SMTP timeout returns 503 and rolls back reset OTP
      configureValidGmailEnv({ EMAIL_PASS: 'topsecretapppass99' });
      const timeoutErr = Object.assign(new Error('Connection timeout'), { code: 'ETIMEDOUT' });
      const sendMailMock = jest.fn().mockRejectedValueOnce(timeoutErr);
      jest.spyOn(nodemailer, 'createTransport').mockReturnValue({
        verify: jest.fn().mockResolvedValue(true),
        sendMail: sendMailMock,
        close: jest.fn()
      });

      const resetFail = await request(app).post('/api/auth/forgot-password').send({ email });
      expect(resetFail.status).toBe(503);
      expect(resetFail.body.error).toMatch(/unable to connect|timed out/i);
      if (mongoose.connection.readyState === 1) {
        const dbUser = await User.findOne({ email }).select('+resetPasswordOtp');
        expect(dbUser.resetPasswordOtp).toBeUndefined();
      }

      // Healthy Gmail SMTP delivers reset OTP
      sendMailMock.mockResolvedValueOnce({ messageId: '<reset-ok-msg>' });
      const resetOk = await request(app).post('/api/auth/forgot-password').send({ email });
      expect(resetOk.status).toBe(200);
      expect(resetOk.body.success).toBe(true);
    } finally {
      process.env.NODE_ENV = origEnv;
    }

    // Connectivity diagnostic utility handles unreachable port/DNS safely without leaking secrets
    configureValidGmailEnv({
      EMAIL_HOST: 'nonexistent.invalid',
      EMAIL_PORT: '587',
      EMAIL_PASS: 'topsecretapppass99'
    });
    const { runConnectivityDiagnostics } = require('../scripts/checkEmailConnectivity');
    const report = await runConnectivityDiagnostics({ verifyAuth: false, timeoutMs: 500 });
    expect(report.ok).toBe(false);
    expect(report.config.host).toBe('nonexistent.invalid');
    expect(report.config.passwordConfigured).toBe(true);
    expect(JSON.stringify(report)).not.toContain('topsecretapppass99');
  });
});
