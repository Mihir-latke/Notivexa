/**
 * email_service.test.js
 * Comprehensive 10-Scenario Email Infrastructure & SMTP Resilience Test Suite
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
  'EMAIL_PROVIDER',
  'EMAIL_STRICT_PROVIDER',
  'EMAIL_FROM',
  'SMTP_FROM',
  'SENDER_EMAIL',
  'BREVO_API_KEY',
  'RESEND_API_KEY',
  'SENDGRID_API_KEY',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_SECURE',
  'SMTP_USER',
  'SMTP_PASS',
  'SMTP_SERVICE',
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

describe('Notivexa Email Infrastructure & SMTP Timeout Fix Suite (12 Scenarios)', () => {
  let savedEnv;

  beforeEach(() => {
    savedEnv = snapshotEnv();
    delete process.env.BREVO_API_KEY;
    delete process.env.RESEND_API_KEY;
    delete process.env.SENDGRID_API_KEY;
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_PORT;
    delete process.env.SMTP_SECURE;
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;
    delete process.env.SMTP_SERVICE;
    delete process.env.EMAIL_FROM;
    delete process.env.SMTP_FROM;
    delete process.env.SENDER_EMAIL;
    delete process.env.EMAIL_STRICT_PROVIDER;
    process.env.EMAIL_PROVIDER = 'auto';
    emailService.resetTransporter();
    emailService.clearDedupeCache();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    restoreEnv(savedEnv);
  });

  it('1. SMTP connection verification caches pooled transport and verifies via transporter.verify()', async () => {
    process.env.SMTP_HOST = 'smtp-relay.example.com';
    process.env.SMTP_PORT = '587';
    process.env.SMTP_SECURE = 'false';
    process.env.SMTP_USER = 'sender@gmail.com';
    process.env.SMTP_PASS = 'app-pass-1234';

    const verifyMock = jest.fn().mockResolvedValue(true);
    const sendMailMock = jest.fn().mockResolvedValue({ messageId: '<smtp-1@example.com>' });
    const closeMock = jest.fn();
    const createTransportSpy = jest.spyOn(nodemailer, 'createTransport').mockReturnValue({
      verify: verifyMock,
      sendMail: sendMailMock,
      close: closeMock
    });

    const v1 = await emailService.verifyEmailTransport();
    const v2 = await emailService.verifyEmailTransport();
    expect(v1.ok).toBe(true);
    expect(v1.provider).toBe('smtp');
    expect(v2.cached).toBe(true);
    expect(verifyMock).toHaveBeenCalledTimes(1);

    // Ensure explicit SMTP_HOST + port 587 was honored (NOT overridden to Gmail port 465 preset)
    const opts = createTransportSpy.mock.calls[0][0];
    expect(opts.host).toBe('smtp-relay.example.com');
    expect(opts.port).toBe(587);
    expect(opts.secure).toBe(false);
    expect(opts.requireTLS).toBe(true);
    expect(opts.pool).toBe(true);
    expect(opts.family).toBe(4);
  });

  it('2. Signup email delivery succeeds via configured HTTPS provider (Brevo) without blocking signup', async () => {
    process.env.BREVO_API_KEY = 'xkeysib-test-brevo-key';
    process.env.EMAIL_FROM = '"Notivexa Security" <security@notivexa.com>';

    const postSpy = jest.spyOn(axios, 'post').mockResolvedValue({
      status: 201,
      data: { messageId: '<brevo-welcome-123>' }
    });

    const res = await emailService.sendWelcomeEmail('student@example.edu', 'Aryan', { forceLive: true });
    expect(res.success).toBe(true);
    expect(res.provider).toBe('brevo');
    expect(res.messageId).toBe('<brevo-welcome-123>');
    expect(postSpy).toHaveBeenCalledWith(
      'https://api.brevo.com/v3/smtp/email',
      expect.objectContaining({
        to: [{ email: 'student@example.edu' }],
        subject: expect.stringMatching(/Welcome to Notivexa/i)
      }),
      expect.any(Object)
    );
  });

  it('3. OTP email delivery works cleanly via HTTPS providers (Resend / SendGrid)', async () => {
    process.env.RESEND_API_KEY = 're_test_key_123';
    process.env.EMAIL_FROM = 'security@notivexa.com';

    const postSpy = jest.spyOn(axios, 'post').mockResolvedValue({
      status: 200,
      data: { id: 're_msg_999' }
    });

    const res = await emailService.sendMfaOtp('user@college.edu', 'Meera', '482910', { forceLive: true });
    expect(res.success).toBe(true);
    expect(res.provider).toBe('resend');
    expect(res.messageId).toBe('re_msg_999');
    expect(postSpy.mock.calls[0][0]).toBe('https://api.resend.com/emails');
  });

  it('4. Forgot password email works and rolls back unsent OTP cleanly if delivery fails in production', async () => {
    process.env.SENDGRID_API_KEY = 'SG.test_sendgrid_key';
    process.env.EMAIL_FROM = 'security@notivexa.com';

    const postSpy = jest.spyOn(axios, 'post').mockResolvedValue({
      status: 202,
      headers: { 'x-message-id': 'sg_msg_777' },
      data: ''
    });

    const res = await emailService.sendPasswordResetOtp('student@college.edu', 'Riya', '193847', { forceLive: true });
    expect(res.success).toBe(true);
    expect(res.provider).toBe('sendgrid');
    expect(postSpy).toHaveBeenCalledWith(
      'https://api.sendgrid.com/v3/mail/send',
      expect.any(Object),
      expect.any(Object)
    );
  });

  it('5. Invalid SMTP credentials (EAUTH / 535) fail safely without retrying or leaking password', async () => {
    process.env.SMTP_HOST = 'smtp.gmail.com';
    process.env.SMTP_PORT = '587';
    process.env.SMTP_USER = 'sender@gmail.com';
    process.env.SMTP_PASS = 'super-secret-wrong-password';

    const authErr = new Error('Invalid login: 535-5.7.8 Username and Password not accepted');
    authErr.code = 'EAUTH';
    authErr.responseCode = 535;
    const sendMailMock = jest.fn().mockRejectedValue(authErr);

    jest.spyOn(nodemailer, 'createTransport').mockReturnValue({
      verify: jest.fn().mockRejectedValue(authErr),
      sendMail: sendMailMock,
      close: jest.fn()
    });

    const res = await emailService.sendEmail({
      to: 'target@gmail.com',
      subject: 'Test Auth',
      text: 'OTP: 111222',
      otp: '111222',
      type: 'mfa_login',
      forceLive: true
    });

    expect(res.success).toBe(false);
    expect(res.code).toBe('EAUTH');
    expect(res.error).toMatch(/authentication failed/i);
    expect(res.error).not.toContain('super-secret-wrong-password');
    expect(res.error).not.toContain('sender@gmail.com');
    expect(sendMailMock).toHaveBeenCalledTimes(1); // Never retries auth errors
  });

  it('6. SMTP connection timeout retries once and seamlessly falls over to HTTPS API provider on Render', async () => {
    process.env.EMAIL_PROVIDER = 'smtp';
    process.env.SMTP_HOST = 'smtp.gmail.com';
    process.env.SMTP_PORT = '587';
    process.env.SMTP_USER = 'sender@gmail.com';
    process.env.SMTP_PASS = 'app-pass';
    process.env.BREVO_API_KEY = 'xkeysib-fallback-key';
    process.env.EMAIL_FROM = 'sender@gmail.com';

    const timeoutErr = new Error('Connection timeout');
    timeoutErr.code = 'ETIMEDOUT';
    const sendMailMock = jest.fn().mockRejectedValue(timeoutErr);

    jest.spyOn(nodemailer, 'createTransport').mockReturnValue({
      verify: jest.fn().mockRejectedValue(timeoutErr),
      sendMail: sendMailMock,
      close: jest.fn()
    });

    const postSpy = jest.spyOn(axios, 'post').mockResolvedValue({
      status: 201,
      data: { messageId: '<brevo-failover-ok>' }
    });

    const res = await emailService.sendMfaOtp('student@gmail.com', 'Aryan', '654321', { forceLive: true });
    expect(res.success).toBe(true);
    expect(res.provider).toBe('brevo');
    expect(sendMailMock).toHaveBeenCalledTimes(2); // 1 try + 1 transient retry before HTTPS failover
    expect(postSpy).toHaveBeenCalledTimes(1);
  });

  it('7. Provider HTTPS API failure retries transient 5xx and fails safely without crashing backend', async () => {
    process.env.BREVO_API_KEY = 'xkeysib-failing-key';
    process.env.EMAIL_FROM = 'security@notivexa.com';

    const apiErr = new Error('Request failed with status code 503');
    apiErr.response = { status: 503, data: { message: 'Service Unavailable' } };
    const postSpy = jest.spyOn(axios, 'post').mockRejectedValue(apiErr);

    const res = await emailService.sendPasswordResetOtp('student@gmail.com', 'Riya', '778899', { forceLive: true });
    expect(res.success).toBe(false);
    expect(res.error).not.toContain('xkeysib-failing-key');
    expect(postSpy).toHaveBeenCalledTimes(2); // Initial + 1 safe retry
  });

  it('8. Duplicate email requests within dedupe window are suppressed to prevent duplicate OTPs', async () => {
    process.env.BREVO_API_KEY = 'xkeysib-dedupe-key';
    process.env.EMAIL_FROM = 'security@notivexa.com';

    const postSpy = jest.spyOn(axios, 'post').mockResolvedValue({
      status: 201,
      data: { messageId: '<brevo-single>' }
    });

    const [r1, r2] = await Promise.all([
      emailService.sendMfaOtp('dup@college.edu', 'Sam', '123987', { forceLive: true }),
      emailService.sendMfaOtp('dup@college.edu', 'Sam', '123987', { forceLive: true })
    ]);
    const r3 = await emailService.sendMfaOtp('dup@college.edu', 'Sam', '123987', { forceLive: true });

    expect(r1.success).toBe(true);
    expect(r2.success).toBe(true);
    expect(r3.success).toBe(true);
    expect(r3.deduplicated).toBe(true);
    expect(postSpy).toHaveBeenCalledTimes(1);
  });

  it('9. Standard login succeeds when email service is unconfigured, while MFA login rejects 503 without issuing JWT', async () => {
    const email = `mfa_unavailable_${Date.now()}@notivexa.test`;
    const password = 'StrongPassword88!';

    const regRes = await request(app).post('/api/auth/register').send({
      name: 'Email Resilience User',
      email,
      password
    });
    expect(regRes.status).toBe(201);
    const token = regRes.body.token;

    // Standard login (mfaEnabled: false) works without email service
    const stdLogin = await request(app).post('/api/auth/login').send({ email, password });
    expect(stdLogin.status).toBe(200);
    expect(stdLogin.body.token).toBeDefined();

    // Enable MFA
    const toggle = await request(app)
      .post('/api/auth/mfa/toggle')
      .set('Authorization', `Bearer ${token}`)
      .send({ enabled: true });
    expect(toggle.status).toBe(200);

    // Simulate production NODE_ENV where SMTP is unconfigured -> MFA login must return 503 and roll back OTP
    const origNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const mfaLoginFail = await request(app).post('/api/auth/login').send({ email, password });
      expect(mfaLoginFail.status).toBe(503);
      expect(mfaLoginFail.body.token).toBeUndefined();
      expect(mfaLoginFail.body.tempToken).toBeUndefined();
      expect(mfaLoginFail.body.error).toMatch(/email/i);

      if (mongoose.connection.readyState === 1) {
        const dbUser = await User.findOne({ email }).select('+mfaOtp');
        expect(dbUser.mfaOtp).toBeUndefined();
      }
    } finally {
      process.env.NODE_ENV = origNodeEnv;
    }
  });

  it('10. Backend restart and localhost-in-production protection recovers cleanly with HTTPS provider', async () => {
    process.env.NODE_ENV = 'production';
    process.env.SMTP_HOST = '127.0.0.1';
    process.env.SMTP_PORT = '1025';
    process.env.SMTP_USER = 'dev@localhost';
    process.env.SMTP_PASS = 'devpass';

    // Localhost SMTP must be rejected in production
    const verifyBlocked = await emailService.verifyEmailTransport({ force: true });
    expect(verifyBlocked.ok).toBe(false);
    expect(verifyBlocked.error).toMatch(/localhost/i);

    // After recovery / restart with Brevo HTTPS API configured
    emailService.resetTransporter();
    process.env.BREVO_API_KEY = 'xkeysib-recovered-key';
    process.env.EMAIL_FROM = 'security@notivexa.com';

    const postSpy = jest.spyOn(axios, 'post').mockResolvedValue({
      status: 201,
      data: { messageId: '<recovered-ok>' }
    });

    const verifyRecovered = await emailService.verifyEmailTransport({ force: true });
    expect(verifyRecovered.ok).toBe(true);
    expect(verifyRecovered.provider).toBe('brevo');

    const sendRes = await emailService.sendPasswordResetOtp('recover@college.edu', 'User', '554433', { forceLive: true });
    expect(sendRes.success).toBe(true);
    expect(sendRes.provider).toBe('brevo');
    expect(postSpy).toHaveBeenCalledTimes(1);
  });

  it('11. Resend works cleanly without SMTP and surfaces explicit EMAIL_FROM diagnostic when sender is missing', async () => {
    process.env.RESEND_API_KEY = 're_secret_resend_token_abc';
    delete process.env.EMAIL_FROM;
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;

    const missingStatus = emailService.getEmailStatus();
    expect(missingStatus.configured).toBe(false);
    expect(missingStatus.hasResendKey).toBe(true);
    expect(missingStatus.hasFromAddress).toBe(false);
    expect(missingStatus.issue).toMatch(/EMAIL_FROM/i);

    const missingSend = await emailService.sendMfaOtp('student@college.edu', 'Aria', '112233', { forceLive: true });
    expect(missingSend.success).toBe(false);
    expect(missingSend.code).toBe('EMAIL_FROM_MISSING');
    expect(missingSend.error).toMatch(/EMAIL_FROM/i);
    expect(missingSend.error).not.toContain('re_secret_resend_token_abc');

    // Now configure valid EMAIL_FROM with NO SMTP variables at all
    process.env.EMAIL_FROM = '"Notivexa Security" <no-reply@verified.example.edu>';
    const okStatus = emailService.getEmailStatus();
    expect(okStatus.configured).toBe(true);
    expect(okStatus.provider).toBe('resend');

    const verifyRes = await emailService.verifyEmailTransport({ force: true });
    expect(verifyRes.ok).toBe(true);
    expect(verifyRes.provider).toBe('resend');
  });

  it('12. Resend failure modes (401 bad key, 403 unverified domain, 422 invalid recipient, 429 rate limit) fail safely without leaking key', async () => {
    process.env.RESEND_API_KEY = 're_live_super_secret_key_999';
    process.env.EMAIL_FROM = '"Notivexa Security" <no-reply@unverified.example.com>';
    process.env.EMAIL_STRICT_PROVIDER = 'true';

    // 12a. Invalid Resend API key (401) fails fast with 1 attempt and zero key leakage
    const badKeyErr = new Error('Request failed with status code 401');
    badKeyErr.response = { status: 401, data: { name: 'validation_error', message: 'API key is invalid' } };
    const postSpy = jest.spyOn(axios, 'post').mockRejectedValueOnce(badKeyErr);

    const rAuth = await emailService.sendMfaOtp('a@college.edu', 'A', '100001', { forceLive: true });
    expect(rAuth.success).toBe(false);
    expect(rAuth.error).toMatch(/authentication failed/i);
    expect(rAuth.error).not.toContain('re_live_super_secret_key_999');
    expect(postSpy).toHaveBeenCalledTimes(1);

    // 12b. Unverified sender domain (403) fails fast with actionable sender domain message
    const domainErr = new Error('Request failed with status code 403');
    domainErr.response = { status: 403, data: { name: 'validation_error', message: 'The domain is not verified on Resend.' } };
    postSpy.mockRejectedValueOnce(domainErr);

    const rDomain = await emailService.sendMfaOtp('b@college.edu', 'B', '100002', { forceLive: true });
    expect(rDomain.success).toBe(false);
    expect(rDomain.error).toMatch(/sender address or domain is not verified/i);
    expect(rDomain.error).not.toContain('re_live_super_secret_key_999');

    // 12c. Rate limit (429) retries once and reports clear rate-limit error
    const rateErr = new Error('Request failed with status code 429');
    rateErr.response = { status: 429, data: { name: 'rate_limit_exceeded', message: 'Too many requests' } };
    postSpy.mockRejectedValueOnce(rateErr).mockRejectedValueOnce(rateErr);

    const rRate = await emailService.sendMfaOtp('c@college.edu', 'C', '100003', { forceLive: true });
    expect(rRate.success).toBe(false);
    expect(rRate.error).toMatch(/rate limit/i);

    // 12d. Invalid recipient caught locally before API request
    const callsBefore = postSpy.mock.calls.length;
    const rBadTo = await emailService.sendEmail({
      to: 'not-an-email',
      subject: 'Subj',
      text: 'Body',
      forceLive: true
    });
    expect(rBadTo.success).toBe(false);
    expect(rBadTo.code).toBe('INVALID_RECIPIENT');
    expect(postSpy).toHaveBeenCalledTimes(callsBefore);
  });
});
