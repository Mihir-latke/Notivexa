const r = require('express').Router();
const rateLimit = require('express-rate-limit');
const c = require('../controllers/authController');
const { authenticate } = require('../middleware/auth');

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many authentication attempts. Please wait a few minutes and try again.' }
});

const otpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many verification code requests. Please wait a few minutes before retrying.' }
});

// Public authentication routes
r.post('/register', loginLimiter, c.register);
r.post('/login', loginLimiter, c.login);
r.post('/logout', c.logout);

// Multi-Factor Authentication (MFA) verification routes
r.post('/verify-mfa', otpLimiter, c.verifyMfa);
r.post('/resend-mfa-otp', otpLimiter, c.resendMfaOtp);

// Forgot & Reset Password routes
r.post('/forgot-password', otpLimiter, c.forgotPassword);
r.post('/verify-reset-otp', otpLimiter, c.verifyResetOtp);
r.post('/reset-password', otpLimiter, c.resetPassword);

// Authenticated user profile and security routes
r.get('/profile', authenticate, c.getProfile);
r.put('/profile', authenticate, c.updateProfile);
r.put('/change-password', authenticate, c.changePassword);
r.post('/mfa/toggle', authenticate, c.toggleMfa);

module.exports = r;
