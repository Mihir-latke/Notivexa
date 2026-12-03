/**
 * Test Suite: Multi-Factor Authentication (MFA), Forgot Password, and Strong Password Policy
 */
// Ensure development mode for test suite
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test_secret_for_automated_testing_32chars_long';
process.env.ALLOW_DEMO_MODE = 'true';
jest.setTimeout(90000);

const request = require('supertest');
const app = require('../server');
const emailService = require('../services/emailService');
const { validatePasswordStrength } = require('../utils/passwordValidator');

describe('Notivexa Security Suite: Strong Password, MFA, and Forgot Password', () => {
  const testEmail = `sec_user_${Date.now()}@notivexa.test`;
  const strongPassword = 'StrongPass12!';
  const updatedPassword = 'NewSecretPass88#';
  let sessionToken = null;
  let userMfaTempToken = null;

  describe('1. Strong Password Policy Validator', () => {
    it('Requires minimum 7 characters total', () => {
      const result = validatePasswordStrength('Ab1!');
      expect(result.valid).toBe(false);
      expect(result.rules.length).toBe(false);
    });

    it('Requires minimum 4 letters [a-zA-Z]', () => {
      const result = validatePasswordStrength('Abc12345!@#');
      expect(result.valid).toBe(false);
      expect(result.rules.letters).toBe(false);
    });

    it('Requires minimum 2 numbers [0-9]', () => {
      const result = validatePasswordStrength('ValidLetters1!');
      expect(result.valid).toBe(false);
      expect(result.rules.numbers).toBe(false);
    });

    it('Requires minimum 1 special key', () => {
      const result = validatePasswordStrength('ValidLetters12');
      expect(result.valid).toBe(false);
      expect(result.rules.special).toBe(false);
    });

    it('Accepts passwords satisfying 4+ letters, 2+ numbers, 1+ special key, 7+ chars', () => {
      expect(validatePasswordStrength('Test12!').valid).toBe(true);
      expect(validatePasswordStrength('Notivexa2026@Pass').valid).toBe(true);
      expect(validatePasswordStrength('Secret99$').valid).toBe(true);
    });
  });

  describe('2. User Registration & Password Enforcement', () => {
    it('Rejects registration with weak password lacking special characters', async () => {
      const res = await request(app)
        .post('/api/auth/register')
        .send({
          name: 'Weak User',
          email: `weak_${Date.now()}@notivexa.test`,
          password: 'Password123' // Missing special character
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/special key/i);
    });

    it('Rejects registration with weak password lacking 2 numbers', async () => {
      const res = await request(app)
        .post('/api/auth/register')
        .send({
          name: 'Weak User',
          email: `weak_${Date.now()}@notivexa.test`,
          password: 'Password1!' // Only 1 number
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/at least 2 numbers/i);
    });

    it('Successfully registers user with strong password', async () => {
      const idempotencyKey = `test-idem-${Date.now()}`;
      const res = await request(app)
        .post('/api/auth/register')
        .set('X-Idempotency-Key', idempotencyKey)
        .send({
          name: 'MFA User',
          email: testEmail,
          password: strongPassword
        });

      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.token).toBeDefined();
      sessionToken = res.body.token;

      // Replaying the exact submission with the same idempotency key (e.g. after ERR_CONNECTION_CLOSED) returns 201
      const replayRes = await request(app)
        .post('/api/auth/register')
        .set('X-Idempotency-Key', idempotencyKey)
        .send({
          name: 'MFA User',
          email: testEmail,
          password: strongPassword
        });

      expect(replayRes.status).toBe(201);
      expect(replayRes.body.success).toBe(true);
      expect(replayRes.body.token).toBe(res.body.token);

      // Replaying with wrong password or different key must still be rejected as 409 Conflict
      const wrongSecretRes = await request(app)
        .post('/api/auth/register')
        .set('X-Idempotency-Key', idempotencyKey)
        .send({
          name: 'MFA User',
          email: testEmail,
          password: 'OtherPassword99!'
        });
      expect(wrongSecretRes.status).toBe(409);

      const dupRes = await request(app)
        .post('/api/auth/register')
        .send({
          name: 'MFA User',
          email: testEmail,
          password: strongPassword
        });
      expect(dupRes.status).toBe(409);
    });
  });

  describe('3. Forgot Password Flow with Email OTP', () => {
    let capturedResetOtp = null;

    it('Dispatches a 6-digit OTP to user email on forgot password request', async () => {
      const res = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: testEmail });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);

      const recent = emailService.getRecentOtp(testEmail);
      expect(recent).toBeDefined();
      expect(recent.type).toBe('password_reset');
      expect(recent.otp).toMatch(/^\d{6}$/);
      capturedResetOtp = recent.otp;
    });

    it('Verifies OTP validity before allowing password reset', async () => {
      // Invalid OTP fails
      const badRes = await request(app)
        .post('/api/auth/verify-reset-otp')
        .send({ email: testEmail, otp: '000000' });
      expect(badRes.status).toBe(400);

      // Correct OTP succeeds
      const goodRes = await request(app)
        .post('/api/auth/verify-reset-otp')
        .send({ email: testEmail, otp: capturedResetOtp });
      expect(goodRes.status).toBe(200);
      expect(goodRes.body.success).toBe(true);
    });

    it('Rejects reset password if new password does not meet strong policy', async () => {
      const res = await request(app)
        .post('/api/auth/reset-password')
        .send({
          email: testEmail,
          otp: capturedResetOtp,
          newPassword: 'weakpassword'
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toBeDefined();
    });

    it('Successfully resets password with valid OTP and strong password', async () => {
      const res = await request(app)
        .post('/api/auth/reset-password')
        .send({
          email: testEmail,
          otp: capturedResetOtp,
          newPassword: updatedPassword
        });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });

    it('Prevents login with old password and verifies new password works', async () => {
      // Old password fails
      const oldRes = await request(app)
        .post('/api/auth/login')
        .send({ email: testEmail, password: strongPassword });
      expect(oldRes.status).toBe(401);

      // New password succeeds
      const newRes = await request(app)
        .post('/api/auth/login')
        .send({ email: testEmail, password: updatedPassword });
      expect(newRes.status).toBe(200);
      expect(newRes.body.token).toBeDefined();
      sessionToken = newRes.body.token;
    });
  });

  describe('4. Multi-Factor Authentication (MFA / 2FA) Flow', () => {
    it('Enables MFA for the authenticated user', async () => {
      const res = await request(app)
        .post('/api/auth/mfa/toggle')
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({ enabled: true });

      expect(res.status).toBe(200);
      expect(res.body.mfaEnabled).toBe(true);
    });

    it('Login challenge triggers MFA requirement and issues temp session token', async () => {
      const res = await request(app)
        .post('/api/auth/login')
        .send({ email: testEmail, password: updatedPassword });

      expect(res.status).toBe(200);
      expect(res.body.mfaRequired).toBe(true);
      expect(res.body.token).toBeUndefined(); // Full JWT not yet issued!
      expect(res.body.tempToken).toBeDefined();
      expect(res.body.email).toBeDefined();

      userMfaTempToken = res.body.tempToken;

      const recent = emailService.getRecentOtp(testEmail);
      expect(recent).toBeDefined();
      expect(recent.type).toBe('mfa_login');
      expect(recent.otp).toMatch(/^\d{6}$/);
    });

    it('Temp MFA token cannot be used to access protected resources', async () => {
      const res = await request(app)
        .get('/api/auth/profile')
        .set('Authorization', `Bearer ${userMfaTempToken}`);

      expect(res.status).toBe(401);
    });

    it('Fails verification with invalid 6-digit OTP', async () => {
      const res = await request(app)
        .post('/api/auth/verify-mfa')
        .send({
          tempToken: userMfaTempToken,
          otp: '123456'
        });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/invalid or expired/i);
    });

    it('Resends MFA OTP on user request', async () => {
      const res = await request(app)
        .post('/api/auth/resend-mfa-otp')
        .send({ tempToken: userMfaTempToken });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.tempToken).toBeDefined();

      userMfaTempToken = res.body.tempToken;
    });

    it('Succeeds with correct MFA OTP and issues full authentication token', async () => {
      const recent = emailService.getRecentOtp(testEmail);
      expect(recent).toBeDefined();
      const validOtp = recent.otp;

      const res = await request(app)
        .post('/api/auth/verify-mfa')
        .send({
          tempToken: userMfaTempToken,
          otp: validOtp
        });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.token).toBeDefined();
      expect(res.body.user).toBeDefined();

      sessionToken = res.body.token;

      // Verify session token now accesses protected route
      const profileRes = await request(app)
        .get('/api/auth/profile')
        .set('Authorization', `Bearer ${sessionToken}`);

      expect(profileRes.status).toBe(200);
      expect(profileRes.body.user.email.toLowerCase()).toBe(testEmail.toLowerCase());
    });

    it('Disabling MFA allows direct login without OTP challenge', async () => {
      const disableRes = await request(app)
        .post('/api/auth/mfa/toggle')
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({ enabled: false });

      expect(disableRes.status).toBe(200);
      expect(disableRes.body.mfaEnabled).toBe(false);

      const loginRes = await request(app)
        .post('/api/auth/login')
        .send({ email: testEmail, password: updatedPassword });

      expect(loginRes.status).toBe(200);
      expect(loginRes.body.mfaRequired).toBeUndefined();
      expect(loginRes.body.token).toBeDefined();
    });

    it('Enforces single-use OTPs, rejects expired OTPs, and locks out after 5 wrong brute-force attempts', async () => {
      // Enable MFA again
      await request(app)
        .post('/api/auth/mfa/toggle')
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({ enabled: true })
        .expect(200);

      // 1. Trigger MFA login & capture valid OTP
      const login1 = await request(app)
        .post('/api/auth/login')
        .send({ email: testEmail, password: updatedPassword })
        .expect(200);
      const validOtp = emailService.getRecentOtp(testEmail).otp;

      // Verify once succeeds
      const verifyOk = await request(app)
        .post('/api/auth/verify-mfa')
        .send({ tempToken: login1.body.tempToken, otp: validOtp });
      expect(verifyOk.status).toBe(200);

      // Replaying the same MFA OTP a second time MUST fail (single-use)
      const verifyReplay = await request(app)
        .post('/api/auth/verify-mfa')
        .send({ tempToken: login1.body.tempToken, otp: validOtp });
      expect(verifyReplay.status).toBe(400);

      // 2. Brute-force 5 invalid attempts invalidates the active MFA OTP and locks out with 429
      const login2 = await request(app)
        .post('/api/auth/login')
        .send({ email: testEmail, password: updatedPassword })
        .expect(200);
      const otpBeforeLockout = emailService.getRecentOtp(testEmail).otp;

      for (let i = 1; i <= 4; i++) {
        const badTry = await request(app)
          .post('/api/auth/verify-mfa')
          .send({ tempToken: login2.body.tempToken, otp: '999999' === otpBeforeLockout ? '888888' : '999999' });
        expect(badTry.status).toBe(400);
      }

      const fifthTry = await request(app)
        .post('/api/auth/verify-mfa')
        .send({ tempToken: login2.body.tempToken, otp: '999999' === otpBeforeLockout ? '888888' : '999999' });
      expect(fifthTry.status).toBe(429);
      expect(fifthTry.body.error).toMatch(/too many invalid verification attempts/i);

      // Even submitting the real OTP right after lockout fails (OTP was invalidated & attempt locked)
      const afterLockoutReal = await request(app)
        .post('/api/auth/verify-mfa')
        .send({ tempToken: login2.body.tempToken, otp: otpBeforeLockout });
      expect(afterLockoutReal.status).toBe(429);
      expect(afterLockoutReal.body.token).toBeUndefined();

      // 3. Password reset single-use & brute-force lockout + resend cooldown
      const origCooldown = process.env.OTP_RESEND_COOLDOWN_MS;
      try {
        await request(app).post('/api/auth/forgot-password').send({ email: testEmail }).expect(200);
        const resetOtp = emailService.getRecentOtp(testEmail).otp;
        const wrongResetOtp = resetOtp === '000000' ? '111111' : '000000';

        // Test resend cooldown when enabled
        process.env.OTP_RESEND_COOLDOWN_MS = '30000';
        const rapidResend = await request(app).post('/api/auth/forgot-password').send({ email: testEmail });
        expect(rapidResend.status).toBe(429);
        process.env.OTP_RESEND_COOLDOWN_MS = '0';

        for (let i = 1; i <= 4; i++) {
          const badResetTry = await request(app)
            .post('/api/auth/verify-reset-otp')
            .send({ email: testEmail, otp: wrongResetOtp });
          expect(badResetTry.status).toBe(400);
        }
        const fifthResetTry = await request(app)
          .post('/api/auth/verify-reset-otp')
          .send({ email: testEmail, otp: wrongResetOtp });
        expect(fifthResetTry.status).toBe(429);

        // Request fresh reset OTP, use it once, confirm second use fails
        await request(app).post('/api/auth/forgot-password').send({ email: testEmail }).expect(200);
        const freshResetOtp = emailService.getRecentOtp(testEmail).otp;

        const okReset = await request(app)
          .post('/api/auth/reset-password')
          .send({ email: testEmail, otp: freshResetOtp, newPassword: 'AnotherStrongPass77!' });
        expect(okReset.status).toBe(200);

        const replayReset = await request(app)
          .post('/api/auth/reset-password')
          .send({ email: testEmail, otp: freshResetOtp, newPassword: 'AnotherStrongPass88!' });
        expect(replayReset.status).toBe(400);

        // 4. Expired MFA OTP & expired Reset OTP are strictly rejected
        const mongoose = require('mongoose');
        const { User } = require('../models');
        const localStore = require('../utils/localStore');
        const pastDate = new Date(Date.now() - 60 * 1000);

        // Expired MFA OTP
        const loginExp = await request(app)
          .post('/api/auth/login')
          .send({ email: testEmail, password: 'AnotherStrongPass77!' })
          .expect(200);
        const expMfaOtp = emailService.getRecentOtp(testEmail).otp;

        if (mongoose.connection.readyState === 1) {
          await User.updateOne({ email: testEmail.toLowerCase() }, { $set: { mfaOtpExpires: pastDate } });
        }
        const localU = localStore.findUserByEmail(testEmail);
        if (localU) localU.mfaOtpExpires = pastDate;

        const mfaExpRes = await request(app)
          .post('/api/auth/verify-mfa')
          .send({ tempToken: loginExp.body.tempToken, otp: expMfaOtp });
        expect(mfaExpRes.status).toBe(400);
        expect(mfaExpRes.body.error).toMatch(/invalid or expired/i);
        expect(mfaExpRes.body.token).toBeUndefined();

        // Expired Password Reset OTP
        await request(app).post('/api/auth/forgot-password').send({ email: testEmail }).expect(200);
        const expResetOtp = emailService.getRecentOtp(testEmail).otp;
        if (mongoose.connection.readyState === 1) {
          await User.updateOne({ email: testEmail.toLowerCase() }, { $set: { resetPasswordExpires: pastDate } });
        }
        if (localU) localU.resetPasswordExpires = pastDate;

        const resetExpRes = await request(app)
          .post('/api/auth/verify-reset-otp')
          .send({ email: testEmail, otp: expResetOtp });
        expect(resetExpRes.status).toBe(400);
        expect(resetExpRes.body.error).toMatch(/invalid or expired/i);
      } finally {
        if (origCooldown === undefined) delete process.env.OTP_RESEND_COOLDOWN_MS;
        else process.env.OTP_RESEND_COOLDOWN_MS = origCooldown;
      }
    });
  });
});
