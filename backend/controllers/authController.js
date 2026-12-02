const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { User } = require('../models');
const localStore = require('../utils/localStore');
const { signToken, signMfaToken, verifyMfaToken } = require('../middleware/auth');
const { validatePasswordStrength } = require('../utils/passwordValidator');
const emailService = require('../services/emailService');
const { ensureDbState, attemptMongoConnect } = require('../utils/dbSync');

function generateOtp() {
  return crypto.randomInt(100000, 999999).toString();
}

function hashOtp(otp) {
  return crypto.createHash('sha256').update(String(otp).trim()).digest('hex');
}

function maskEmail(email) {
  if (!email || !email.includes('@')) return email;
  const [local, domain] = email.split('@');
  if (local.length <= 2) return `${local[0]}***@${domain}`;
  return `${local[0]}${'*'.repeat(local.length - 2)}${local[local.length - 1]}@${domain}`;
}

const isDbConnected = () => mongoose.connection.readyState === 1;

function getBody(req) {
  return req && req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? req.body
    : {};
}

function isDatabaseError(err) {
  if (!err) return false;
  const name = String(err.name || '');
  const msg = String(err.message || '');
  return (
    name.includes('MongoServerSelectionError') ||
    name.includes('MongoNetworkError') ||
    name.includes('MongoNotConnectedError') ||
    name.includes('MongoTimeoutError') ||
    (name === 'MongooseError' && /initial connection|buffering timed out|Client must be connected/i.test(msg))
  );
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OTP_CODE_REGEX = /^\d{6}$/;
const MAX_OTP_ATTEMPTS = 5;
const MFA_OTP_TTL_MS = 5 * 60 * 1000;
const RESET_OTP_TTL_MS = 10 * 60 * 1000;

function getOtpResendCooldownMs() {
  if (process.env.OTP_RESEND_COOLDOWN_MS !== undefined) {
    const parsed = Number(process.env.OTP_RESEND_COOLDOWN_MS);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 30000;
  }
  return process.env.NODE_ENV === 'test' ? 0 : 30000;
}

function otpHashesMatch(storedHex, candidateHex) {
  if (typeof storedHex !== 'string' || typeof candidateHex !== 'string') return false;
  const a = Buffer.from(storedHex, 'utf8');
  const b = Buffer.from(candidateHex, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function getResendWaitSeconds(sentAt) {
  const cooldownMs = getOtpResendCooldownMs();
  if (!sentAt || cooldownMs <= 0) return 0;
  const elapsed = Date.now() - new Date(sentAt).getTime();
  if (elapsed < cooldownMs) {
    return Math.max(1, Math.ceil((cooldownMs - elapsed) / 1000));
  }
  return 0;
}

async function issueMfaChallenge({ mongoUser = null, localUser = null, userId, email, name, res, isResend = false }) {
  const existingSentAt = mongoUser?.mfaOtpSentAt || localUser?.mfaOtpSentAt;
  if (isResend) {
    const waitSec = getResendWaitSeconds(existingSentAt);
    if (waitSec > 0) {
      return res.status(429).json({
        error: `Please wait ${waitSec}s before requesting another verification code.`
      });
    }
  }

  const otp = generateOtp();
  const otpHash = hashOtp(otp);
  const expiresAt = new Date(Date.now() + MFA_OTP_TTL_MS);
  const sentAt = new Date();
  const targetEmail = (email || mongoUser?.email || localUser?.email || '').toLowerCase().trim();
  const targetName = name || mongoUser?.name || localUser?.name || 'Student';
  const targetId = userId || mongoUser?._id || localUser?._id || localUser?.id;

  if (mongoUser) {
    mongoUser.mfaOtp = otpHash;
    mongoUser.mfaOtpExpires = expiresAt;
    mongoUser.mfaOtpAttempts = 0;
    mongoUser.mfaOtpSentAt = sentAt;
    await mongoUser.save();
  } else if (localUser) {
    localStore.setMfaOtp(targetId, otpHash, expiresAt);
  }

  const emailRes = await emailService.sendMfaOtp(targetEmail, targetName, otp);
  if (!emailRes.success && process.env.NODE_ENV !== 'test') {
    if (mongoUser) {
      mongoUser.mfaOtp = undefined;
      mongoUser.mfaOtpExpires = undefined;
      mongoUser.mfaOtpAttempts = 0;
      mongoUser.mfaOtpSentAt = undefined;
      await mongoUser.save().catch(() => {});
    } else if (localUser) {
      localStore.clearMfaOtp(targetId);
    }
    console.error(`[Auth ${isResend ? 'Resend MFA' : 'Login MFA'} Email Error] ${maskEmail(targetEmail)}: ${emailRes.error}`);
    return res.status(503).json({
      error: emailRes.error || 'Email service is temporarily unavailable to send verification code.'
    });
  }

  const tempToken = signMfaToken(targetId);
  return res.json({
    success: true,
    ...(isResend ? {} : { mfaRequired: true }),
    tempToken,
    email: maskEmail(targetEmail),
    message: isResend
      ? 'A new verification code has been sent to your email.'
      : 'Two-factor authentication code sent to your email.'
  });
}

const REGISTER_IDEMPOTENCY_TTL_MS = 5 * 60 * 1000;
const REGISTER_IDEMPOTENCY_MAX = 500;
const registerIdempotencyCache = new Map();
const registerInFlight = new Map();

function hashSubmissionSecret(password) {
  return crypto.createHash('sha256').update(String(password)).digest();
}

function digestsMatch(a, b) {
  return Buffer.isBuffer(a) && Buffer.isBuffer(b) && a.length === b.length && crypto.timingSafeEqual(a, b);
}

function resolveIdempotencyKey(req) {
  const raw = req.headers['x-idempotency-key'] || req.body?.idempotencyKey;
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length < 8 || trimmed.length > 128) return null;
  return trimmed;
}

function getIdempotentRegistration(key, normEmail, passwordDigest) {
  if (!key) return null;
  const entry = registerIdempotencyCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.createdAt > REGISTER_IDEMPOTENCY_TTL_MS) {
    registerIdempotencyCache.delete(key);
    return null;
  }
  if (entry.email !== normEmail || !digestsMatch(entry.passwordDigest, passwordDigest)) {
    return null;
  }
  return entry.payload;
}

function setIdempotentRegistration(key, normEmail, passwordDigest, payload) {
  if (!key) return;
  if (registerIdempotencyCache.size >= REGISTER_IDEMPOTENCY_MAX) {
    const oldestKey = registerIdempotencyCache.keys().next().value;
    if (oldestKey) registerIdempotencyCache.delete(oldestKey);
  }
  registerIdempotencyCache.set(key, {
    email: normEmail,
    passwordDigest,
    payload,
    createdAt: Date.now()
  });
}

exports.register = async (req, res, next) => {
  try {
    await ensureDbState(10000);
    const { name, email, password, institution, preferredLanguage } = getBody(req);
    if (!name || !email || !password) {
      return res.status(400).json({ error: 'Name, email, and password are required.' });
    }

    if (typeof name !== 'string' || name.trim().length < 2 || name.trim().length > 100) {
      return res.status(400).json({ error: 'Name must be between 2 and 100 characters.' });
    }

    if (typeof email !== 'string') return res.status(400).json({ error: 'Please provide a valid email address.' });
    const normEmail = email.toLowerCase().trim();
    if (!EMAIL_REGEX.test(normEmail) || normEmail.length > 255) {
      return res.status(400).json({ error: 'Please provide a valid email address.' });
    }

    if (typeof password !== 'string' || password.length < 6 || password.length > 128) {
      return res.status(400).json({ error: 'Password must be at least 6 characters long.' });
    }

    const pwCheck = validatePasswordStrength(password);
    if (!pwCheck.valid) {
      return res.status(400).json({ error: pwCheck.message });
    }

    const safeInstitution = typeof institution === 'string' ? institution.trim().slice(0, 200) : '';
    const safePreferredLang = (typeof preferredLanguage === 'string' && preferredLanguage.trim())
      ? preferredLanguage.trim().slice(0, 50)
      : 'English';

    const idempotencyKey = resolveIdempotencyKey(req);
    const passwordDigest = hashSubmissionSecret(password);

    // Replay cached registration response if client retries the exact submission after a connection drop
    const cached = getIdempotentRegistration(idempotencyKey, normEmail, passwordDigest);
    if (cached) {
      return res.status(201).json(cached);
    }

    const flightKey = idempotencyKey ? `${idempotencyKey}:${normEmail}` : null;
    if (flightKey && registerInFlight.has(flightKey)) {
      const existingFlight = registerInFlight.get(flightKey);
      if (digestsMatch(existingFlight.passwordDigest, passwordDigest)) {
        const result = await existingFlight.promise;
        return res.status(result.status).json(result.body);
      }
    }

    // SECURITY: Force role to 'student'. Never allow public self-assignment of 'admin' or 'teacher'
    const assignedRole = 'student';
    const allowLocalSync = process.env.NODE_ENV !== 'production' || process.env.ALLOW_DEMO_MODE === 'true';

    const executeRegistration = async () => {
      // 1. If MongoDB Atlas is connected, use MongoDB as the authoritative store
      if (isDbConnected()) {
        const existing = await User.findOne({ email: normEmail });
        if (existing) {
          console.info(`[Auth Register Conflict] ${maskEmail(normEmail)} already registered in MongoDB`);
          return { status: 409, body: { error: 'Email is already registered. Please sign in.' } };
        }
        if (allowLocalSync) {
          const existingLocal = localStore.findUserByEmail(normEmail);
          if (existingLocal) {
            return { status: 409, body: { error: 'Email is already registered. Please sign in.' } };
          }
        }

        const user = await User.create({
          name: name.trim(),
          email: normEmail,
          password,
          role: assignedRole,
          institution: safeInstitution,
          preferredLanguage: safePreferredLang,
          isActive: true,
          mfaEnabled: false
        });

        // Cache in memory without re-running expensive bcrypt hashing or blocking response on disk I/O
        if (allowLocalSync) {
          try {
            localStore.cacheSyncedUser({
              _id: user._id,
              name: user.name,
              email: normEmail,
              passwordHash: user.password,
              role: assignedRole,
              institution: user.institution,
              preferredLanguage: user.preferredLanguage,
              persist: process.env.NODE_ENV !== 'production'
            });
          } catch (e) {
            // Local cache ignore if duplicate
          }
        }

        const payload = {
          success: true,
          token: signToken(user._id),
          user: user.toJSON()
        };
        setIdempotentRegistration(idempotencyKey, normEmail, passwordDigest, payload);
        console.info(`[Auth Register] Account created for ${maskEmail(normEmail)}`);
        if (emailService.isEmailConfigured() && process.env.NODE_ENV !== 'test') {
          emailService.sendWelcomeEmail(normEmail, user.name).catch(err => {
            console.warn('[Welcome Email Skip]', err?.message || err);
          });
        }
        return { status: 201, body: payload };
      }

      // 2. If MongoDB is not connected, use the autonomous local database store (or reject in production)
      if (process.env.NODE_ENV === 'production' && process.env.ALLOW_DEMO_MODE !== 'true') {
        console.error(`[Auth Register Error] MongoDB unavailable in production for ${maskEmail(normEmail)}`);
        return { status: 503, body: { error: 'Database service is currently unavailable. Please try again shortly.' } };
      }

      console.log(`[Auth] MongoDB not connected: Registering "${maskEmail(normEmail)}" in autonomous local store`);
      const existingLocal = localStore.findUserByEmail(normEmail);
      if (existingLocal) {
        return { status: 409, body: { error: 'Email is already registered. Please sign in.' } };
      }

      const newUser = await localStore.createUser({
        name: name.trim(),
        email: normEmail,
        password,
        role: assignedRole,
        institution: safeInstitution,
        preferredLanguage: safePreferredLang
      });

      // Trigger background attempt to connect & sync to MongoDB Atlas
      attemptMongoConnect().catch(() => {});

      const payload = {
        success: true,
        token: signToken(newUser._id || newUser.id),
        user: newUser,
        message: 'Account created successfully!'
      };
      setIdempotentRegistration(idempotencyKey, normEmail, passwordDigest, payload);
      return { status: 201, body: payload };
    };

    const promise = executeRegistration();
    if (flightKey) {
      registerInFlight.set(flightKey, { promise, passwordDigest });
    }

    try {
      const result = await promise;
      return res.status(result.status).json(result.body);
    } finally {
      if (flightKey) {
        registerInFlight.delete(flightKey);
      }
    }
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ error: 'Email is already registered. Please sign in.' });
    }
    if (isDatabaseError(err)) {
      console.error(`[Auth Register DB Error] ${err.name}: ${err.message}`);
      return res.status(503).json({ error: 'Database service is temporarily unavailable. Please try again shortly.' });
    }
    console.error(`[Auth Register Unexpected Error] ${err.name}: ${err.message}`);
    next(err);
  }
};

exports.login = async (req, res, next) => {
  try {
    await ensureDbState(10000);

    const { email, password } = getBody(req);
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }
    if (typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: 'Email and password must be valid text.' });
    }

    const normEmail = email.toLowerCase().trim();
    if (!EMAIL_REGEX.test(normEmail) || normEmail.length > 255) {
      return res.status(400).json({ error: 'Please provide a valid email address.' });
    }

    // 1. Try MongoDB if connected
    if (isDbConnected()) {
      const user = await User.findOne({ email: normEmail }).select('+password');
      if (user) {
        const isMatch = await user.comparePassword(password);
        if (isMatch) {
          if (!user.isActive) {
            console.warn(`[Auth Login Blocked] Inactive account: ${maskEmail(normEmail)}`);
            return res.status(403).json({ error: 'Account has been deactivated. Please contact support.' });
          }

          if (user.mfaEnabled) {
            return issueMfaChallenge({
              mongoUser: user,
              email: normEmail,
              name: user.name,
              res
            });
          }

          console.info(`[Auth Login] Success for ${maskEmail(normEmail)}`);
          return res.json({
            success: true,
            token: signToken(user._id),
            user
          });
        }
        console.info(`[Auth Login Fail] Incorrect password for ${maskEmail(normEmail)}`);
      }

      // If user registered in localStore before DB connected, find and migrate securely using stored hash!
      const localUser = localStore.findUserByEmail(normEmail);
      if (localUser && localUser.passwordHash) {
        const isMatch = await localStore.comparePassword(localUser, password);
        if (isMatch) {
          if (!localUser.isActive) {
            return res.status(403).json({ error: 'Account has been deactivated.' });
          }

          try {
            const uid = (localUser._id && mongoose.Types.ObjectId.isValid(localUser._id))
              ? new mongoose.Types.ObjectId(localUser._id)
              : new mongoose.Types.ObjectId();
            const doc = {
              _id: uid,
              name: localUser.name,
              email: normEmail,
              password: localUser.passwordHash,
              role: localUser.role || 'student',
              institution: localUser.institution || '',
              preferredLanguage: localUser.preferredLanguage || 'English',
              isActive: true,
              mfaEnabled: Boolean(localUser.mfaEnabled),
              studyStats: localUser.studyStats || { documentsUploaded: 0, notesGenerated: 0, flashcardsCreated: 0 },
              createdAt: localUser.createdAt ? new Date(localUser.createdAt) : new Date(),
              updatedAt: new Date()
            };
            await User.collection.insertOne(doc);
            const syncedUser = await User.findById(uid);
            console.log(`[Auth Login] Auto-migrated local user to MongoDB Atlas: ${maskEmail(normEmail)}`);

            if (syncedUser) {
              if (syncedUser.mfaEnabled) {
                return issueMfaChallenge({
                  mongoUser: syncedUser,
                  email: normEmail,
                  name: syncedUser.name,
                  res
                });
              }

              return res.json({
                success: true,
                token: signToken(syncedUser._id),
                user: syncedUser
              });
            }
          } catch (migrateErr) {
            console.warn('[Auth Auto-Migration Warn]', migrateErr.message);
          }

          const safeUser = { ...localUser };
          delete safeUser.passwordHash;

          if (localUser.mfaEnabled) {
            return issueMfaChallenge({
              localUser,
              userId: localUser._id || localUser.id,
              email: normEmail,
              name: localUser.name,
              res
            });
          }

          return res.json({
            success: true,
            token: signToken(safeUser._id || safeUser.id),
            user: safeUser
          });
        }
      }

      if (!user) {
        console.info(`[Auth Login Fail] Unregistered email: ${maskEmail(normEmail)}`);
      }
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    // 2. Fallback to local store when DB disconnected
    if (process.env.NODE_ENV === 'production' && process.env.ALLOW_DEMO_MODE !== 'true') {
      console.error(`[Auth Login Error] MongoDB unavailable in production for ${maskEmail(normEmail)}`);
      return res.status(503).json({ error: 'Database service is currently unavailable. Please try again shortly.' });
    }

    const localUser = localStore.findUserByEmail(normEmail);
    if (localUser) {
      const isMatch = await localStore.comparePassword(localUser, password);
      if (isMatch) {
        if (!localUser.isActive) {
          return res.status(403).json({ error: 'Account has been deactivated.' });
        }

        if (localUser.mfaEnabled) {
          return issueMfaChallenge({
            localUser,
            userId: localUser._id || localUser.id,
            email: normEmail,
            name: localUser.name,
            res
          });
        }

        const safeUser = { ...localUser };
        delete safeUser.passwordHash;

        attemptMongoConnect().catch(() => {});

        return res.json({
          success: true,
          token: signToken(safeUser._id || safeUser.id),
          user: safeUser
        });
      }
    }

    return res.status(401).json({ error: 'Invalid email or password.' });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ error: 'Email is already registered. Please sign in.' });
    }
    if (isDatabaseError(err)) {
      console.error(`[Auth Login DB Error] ${err.name}: ${err.message}`);
      return res.status(503).json({ error: 'Database service is temporarily unavailable. Please try again shortly.' });
    }
    console.error(`[Auth Login Unexpected Error] ${err.name}: ${err.message}`);
    next(err);
  }
};

async function verifyMongoOtpField({
  user,
  otpHash,
  now,
  otpField,
  expiresField,
  attemptsField,
  sentAtField,
  consumeOnSuccess = false
}) {
  if ((user[attemptsField] || 0) >= MAX_OTP_ATTEMPTS) {
    if (user[otpField] || user[expiresField]) {
      user[otpField] = undefined;
      user[expiresField] = undefined;
      await user.save();
    }
    return { ok: false, status: 429, error: 'Too many invalid verification attempts. Please request a new verification code.' };
  }

  if (!user[otpField] || !user[expiresField] || user[expiresField] < now) {
    if (user[otpField] || user[expiresField]) {
      user[otpField] = undefined;
      user[expiresField] = undefined;
      user[attemptsField] = 0;
      await user.save().catch(() => {});
    }
    return { ok: false, status: 400, error: 'Invalid or expired verification code.' };
  }

  if (!otpHashesMatch(user[otpField], otpHash)) {
    const attempts = (user[attemptsField] || 0) + 1;
    user[attemptsField] = attempts;
    if (attempts >= MAX_OTP_ATTEMPTS) {
      user[otpField] = undefined;
      user[expiresField] = undefined;
      await user.save();
      return {
        ok: false,
        status: 429,
        error: 'Too many invalid verification attempts. This verification code has been invalidated; please request a new code.'
      };
    }
    await user.save();
    return { ok: false, status: 400, error: 'Invalid or expired verification code.' };
  }

  if (consumeOnSuccess) {
    user[otpField] = undefined;
    user[expiresField] = undefined;
    user[attemptsField] = 0;
    if (sentAtField) user[sentAtField] = undefined;
  }
  return { ok: true };
}

function verifyLocalOtpField({
  localUser,
  otpHash,
  now,
  otpField,
  expiresField,
  attemptsField,
  clearFn,
  recordFailFn
}) {
  if ((localUser[attemptsField] || 0) >= MAX_OTP_ATTEMPTS) {
    return { ok: false, status: 429, error: 'Too many invalid verification attempts. Please request a new verification code.' };
  }

  if (!localUser[otpField] || !localUser[expiresField] || new Date(localUser[expiresField]) < now) {
    clearFn();
    return { ok: false, status: 400, error: 'Invalid or expired verification code.' };
  }

  if (!otpHashesMatch(localUser[otpField], otpHash)) {
    const { locked } = recordFailFn(MAX_OTP_ATTEMPTS);
    if (locked) {
      return {
        ok: false,
        status: 429,
        error: 'Too many invalid verification attempts. This verification code has been invalidated; please request a new code.'
      };
    }
    return { ok: false, status: 400, error: 'Invalid or expired verification code.' };
  }

  return { ok: true };
}

exports.verifyMfa = async (req, res, next) => {
  try {
    await ensureDbState(10000);
    const { tempToken, otp } = getBody(req);
    if (!tempToken || !otp || typeof tempToken !== 'string' || typeof otp !== 'string') {
      return res.status(400).json({ error: 'Session token and 6-digit verification code are required.' });
    }

    const decoded = verifyMfaToken(tempToken);
    if (!decoded || !decoded.id) {
      return res.status(401).json({ error: 'Verification session expired or invalid. Please sign in again.' });
    }

    const cleanOtp = otp.trim();
    if (!OTP_CODE_REGEX.test(cleanOtp)) {
      return res.status(400).json({ error: 'Invalid or expired verification code.' });
    }

    const userId = decoded.id;
    const otpHash = hashOtp(cleanOtp);
    const now = new Date();

    if (isDbConnected() && mongoose.Types.ObjectId.isValid(userId)) {
      const user = await User.findById(userId).select('+mfaOtp +mfaOtpExpires +mfaOtpAttempts +mfaOtpSentAt');
      if (user) {
        const check = await verifyMongoOtpField({
          user,
          otpHash,
          now,
          otpField: 'mfaOtp',
          expiresField: 'mfaOtpExpires',
          attemptsField: 'mfaOtpAttempts',
          sentAtField: 'mfaOtpSentAt',
          consumeOnSuccess: true
        });
        if (!check.ok) return res.status(check.status).json({ error: check.error });
        await user.save();

        return res.json({
          success: true,
          token: signToken(user._id),
          user
        });
      }
    }

    const localUser = localStore.findUserById(userId);
    if (localUser) {
      const check = verifyLocalOtpField({
        localUser,
        otpHash,
        now,
        otpField: 'mfaOtp',
        expiresField: 'mfaOtpExpires',
        attemptsField: 'mfaOtpAttempts',
        clearFn: () => localStore.clearMfaOtp(userId),
        recordFailFn: (max) => localStore.recordFailedMfaAttempt(userId, max)
      });
      if (!check.ok) return res.status(check.status).json({ error: check.error });

      localStore.clearMfaOtp(userId);
      const safe = { ...localUser };
      delete safe.passwordHash;
      delete safe.mfaOtp;
      delete safe.mfaOtpExpires;
      delete safe.mfaOtpAttempts;
      delete safe.mfaOtpSentAt;

      return res.json({
        success: true,
        token: signToken(safe._id || safe.id),
        user: safe
      });
    }

    return res.status(404).json({ error: 'User account not found.' });
  } catch (err) {
    if (isDatabaseError(err)) return res.status(503).json({ error: 'Database service is temporarily unavailable.' });
    next(err);
  }
};

exports.resendMfaOtp = async (req, res, next) => {
  try {
    await ensureDbState(10000);
    const { tempToken } = getBody(req);
    if (!tempToken || typeof tempToken !== 'string') {
      return res.status(400).json({ error: 'Session token is required.' });
    }

    const decoded = verifyMfaToken(tempToken);
    if (!decoded || !decoded.id) {
      return res.status(401).json({ error: 'Verification session expired. Please sign in again.' });
    }

    const userId = decoded.id;

    if (isDbConnected() && mongoose.Types.ObjectId.isValid(userId)) {
      const user = await User.findById(userId).select('+mfaOtpSentAt');
      if (user) {
        return issueMfaChallenge({
          mongoUser: user,
          email: user.email,
          name: user.name,
          res,
          isResend: true
        });
      }
    }

    const localUser = localStore.findUserById(userId);
    if (localUser) {
      return issueMfaChallenge({
        localUser,
        userId,
        email: localUser.email,
        name: localUser.name,
        res,
        isResend: true
      });
    }

    return res.status(404).json({ error: 'User account not found.' });
  } catch (err) {
    if (isDatabaseError(err)) return res.status(503).json({ error: 'Database service is temporarily unavailable.' });
    next(err);
  }
};

exports.forgotPassword = async (req, res, next) => {
  try {
    await ensureDbState(10000);
    const { email } = getBody(req);
    if (!email || typeof email !== 'string') {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }

    const normEmail = email.toLowerCase().trim();
    if (!EMAIL_REGEX.test(normEmail)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }

    const otp = generateOtp();
    const otpHash = hashOtp(otp);
    const expiresAt = new Date(Date.now() + RESET_OTP_TTL_MS);
    const sentAt = new Date();

    let userFound = false;
    let emailResult = null;
    let mongoUserDoc = null;
    let usedLocalStore = false;

    if (isDbConnected()) {
      const user = await User.findOne({ email: normEmail }).select('+resetPasswordOtpSentAt');
      if (user) {
        const waitSec = getResendWaitSeconds(user.resetPasswordOtpSentAt);
        if (waitSec > 0) {
          return res.status(429).json({
            error: `Please wait ${waitSec}s before requesting another password reset code.`
          });
        }
        userFound = true;
        mongoUserDoc = user;
        user.resetPasswordOtp = otpHash;
        user.resetPasswordExpires = expiresAt;
        user.resetPasswordAttempts = 0;
        user.resetPasswordOtpSentAt = sentAt;
        await user.save();
        emailResult = await emailService.sendPasswordResetOtp(normEmail, user.name, otp);
      }
    }

    if (!userFound) {
      const localUser = localStore.findUserByEmail(normEmail);
      if (localUser) {
        const waitSec = getResendWaitSeconds(localUser.resetPasswordOtpSentAt);
        if (waitSec > 0) {
          return res.status(429).json({
            error: `Please wait ${waitSec}s before requesting another password reset code.`
          });
        }
        userFound = true;
        usedLocalStore = true;
        localStore.setResetPasswordOtp(normEmail, otpHash, expiresAt);
        emailResult = await emailService.sendPasswordResetOtp(normEmail, localUser.name, otp);
      }
    }

    // Roll back unsent OTP and return 503 if email delivery failed
    if (userFound && emailResult && !emailResult.success && process.env.NODE_ENV !== 'test') {
      if (mongoUserDoc) {
        mongoUserDoc.resetPasswordOtp = undefined;
        mongoUserDoc.resetPasswordExpires = undefined;
        mongoUserDoc.resetPasswordAttempts = 0;
        mongoUserDoc.resetPasswordOtpSentAt = undefined;
        await mongoUserDoc.save().catch(() => {});
      }
      if (usedLocalStore) {
        localStore.clearResetPasswordOtp(normEmail);
      }
      return res.status(503).json({
        error: emailResult.error || 'Email delivery service is temporarily unavailable.'
      });
    }

    return res.json({
      success: true,
      email: maskEmail(normEmail),
      message: 'Verification code sent to your email inbox.'
    });
  } catch (err) {
    if (isDatabaseError(err)) return res.status(503).json({ error: 'Database service is temporarily unavailable.' });
    next(err);
  }
};

exports.verifyResetOtp = async (req, res, next) => {
  try {
    await ensureDbState(10000);
    const { email, otp } = getBody(req);
    if (!email || !otp || typeof email !== 'string' || typeof otp !== 'string') {
      return res.status(400).json({ error: 'Email and 6-digit verification code are required.' });
    }

    const cleanOtp = otp.trim();
    if (!OTP_CODE_REGEX.test(cleanOtp)) {
      return res.status(400).json({ error: 'Invalid or expired verification code.' });
    }

    const normEmail = email.toLowerCase().trim();
    const otpHash = hashOtp(cleanOtp);
    const now = new Date();

    if (isDbConnected()) {
      const user = await User.findOne({ email: normEmail }).select('+resetPasswordOtp +resetPasswordExpires +resetPasswordAttempts');
      if (user) {
        const check = await verifyMongoOtpField({
          user,
          otpHash,
          now,
          otpField: 'resetPasswordOtp',
          expiresField: 'resetPasswordExpires',
          attemptsField: 'resetPasswordAttempts',
          consumeOnSuccess: false
        });
        if (!check.ok) return res.status(check.status).json({ error: check.error });
        return res.json({ success: true, message: 'Verification code verified successfully.' });
      }
    }

    const localUser = localStore.findUserByEmail(normEmail);
    if (localUser) {
      const check = verifyLocalOtpField({
        localUser,
        otpHash,
        now,
        otpField: 'resetPasswordOtp',
        expiresField: 'resetPasswordExpires',
        attemptsField: 'resetPasswordAttempts',
        clearFn: () => localStore.clearResetPasswordOtp(normEmail),
        recordFailFn: (max) => localStore.recordFailedResetOtpAttempt(normEmail, max)
      });
      if (!check.ok) return res.status(check.status).json({ error: check.error });
      return res.json({ success: true, message: 'Verification code verified successfully.' });
    }

    return res.status(400).json({ error: 'Invalid or expired verification code.' });
  } catch (err) {
    if (isDatabaseError(err)) return res.status(503).json({ error: 'Database service is temporarily unavailable.' });
    next(err);
  }
};

exports.resetPassword = async (req, res, next) => {
  try {
    await ensureDbState(10000);
    const { email, otp, newPassword } = getBody(req);
    if (!email || !otp || !newPassword || typeof email !== 'string' || typeof otp !== 'string' || typeof newPassword !== 'string') {
      return res.status(400).json({ error: 'Email, verification code, and new password are required.' });
    }

    const pwCheck = validatePasswordStrength(newPassword);
    if (!pwCheck.valid) {
      return res.status(400).json({ error: pwCheck.message });
    }

    const cleanOtp = otp.trim();
    if (!OTP_CODE_REGEX.test(cleanOtp)) {
      return res.status(400).json({ error: 'Invalid or expired verification code.' });
    }

    const normEmail = email.toLowerCase().trim();
    const otpHash = hashOtp(cleanOtp);
    const now = new Date();
    let updated = false;

    if (isDbConnected()) {
      const user = await User.findOne({ email: normEmail }).select('+password +resetPasswordOtp +resetPasswordExpires +resetPasswordAttempts');
      if (user) {
        const check = await verifyMongoOtpField({
          user,
          otpHash,
          now,
          otpField: 'resetPasswordOtp',
          expiresField: 'resetPasswordExpires',
          attemptsField: 'resetPasswordAttempts',
          sentAtField: 'resetPasswordOtpSentAt',
          consumeOnSuccess: true
        });
        if (!check.ok) return res.status(check.status).json({ error: check.error });

        user.password = newPassword;
        await user.save();
        updated = true;

        // Also update localStore if cached there
        const localUser = localStore.findUserByEmail(normEmail);
        if (localUser) {
          const hash = await bcrypt.hash(newPassword, 12);
          localStore.setUserPassword(localUser._id || localUser.id, hash);
        }
      }
    }

    if (!updated) {
      const localUser = localStore.findUserByEmail(normEmail);
      if (localUser) {
        const check = verifyLocalOtpField({
          localUser,
          otpHash,
          now,
          otpField: 'resetPasswordOtp',
          expiresField: 'resetPasswordExpires',
          attemptsField: 'resetPasswordAttempts',
          clearFn: () => localStore.clearResetPasswordOtp(normEmail),
          recordFailFn: (max) => localStore.recordFailedResetOtpAttempt(normEmail, max)
        });
        if (!check.ok) return res.status(check.status).json({ error: check.error });

        const hash = await bcrypt.hash(newPassword, 12);
        localStore.setUserPassword(localUser._id || localUser.id, hash);
        updated = true;
      }
    }

    if (!updated) {
      return res.status(400).json({ error: 'Unable to reset password. Please request a new verification code.' });
    }

    return res.json({
      success: true,
      message: 'Password reset successful! You may now sign in with your new password.'
    });
  } catch (err) {
    if (isDatabaseError(err)) return res.status(503).json({ error: 'Database service is temporarily unavailable.' });
    next(err);
  }
};

exports.toggleMfa = async (req, res, next) => {
  try {
    await ensureDbState(10000);
    const userId = req.user?.id || req.user?._id;
    const { enabled } = getBody(req);
    const isEnabled = Boolean(enabled);

    if (isDbConnected() && mongoose.Types.ObjectId.isValid(userId)) {
      const user = await User.findById(userId);
      if (user) {
        user.mfaEnabled = isEnabled;
        user.mfaOtp = undefined;
        user.mfaOtpExpires = undefined;
        await user.save();

        localStore.toggleMfa(userId, isEnabled);

        return res.json({
          success: true,
          mfaEnabled: user.mfaEnabled,
          message: isEnabled ? 'Two-Factor Authentication has been enabled.' : 'Two-Factor Authentication has been disabled.'
        });
      }
    }

    const updated = localStore.toggleMfa(userId, isEnabled);
    if (updated) {
      return res.json({
        success: true,
        mfaEnabled: updated.mfaEnabled,
        message: isEnabled ? 'Two-Factor Authentication has been enabled.' : 'Two-Factor Authentication has been disabled.'
      });
    }

    return res.status(404).json({ error: 'User account not found.' });
  } catch (err) {
    next(err);
  }
};

exports.getProfile = async (req, res, next) => {
  try {
    await ensureDbState(10000);
    const userId = req.user?.id || req.user?._id;
    if (isDbConnected() && mongoose.Types.ObjectId.isValid(userId)) {
      const user = await User.findById(userId);
      if (user) return res.json({ success: true, user });
    }

    const localUser = localStore.findUserById(userId);
    if (localUser) {
      const safe = { ...localUser };
      delete safe.passwordHash;
      return res.json({ success: true, user: safe });
    }

    res.json({ success: true, user: req.user });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ error: 'Email is already registered. Please sign in.' });
    }
    if (isDatabaseError(err)) return res.status(503).json({ error: 'Database service is temporarily unavailable.' });
    next(err);
  }
};

exports.updateProfile = async (req, res, next) => {
  try {
    await ensureDbState(10000);
    const userId = req.user?.id || req.user?._id;
    const { name, institution, preferredLanguage, defaultOutputLanguage } = getBody(req);
    const safeUpdates = {};
    if (name && typeof name === 'string') safeUpdates.name = name.trim();
    if (institution !== undefined) safeUpdates.institution = typeof institution === 'string' ? institution.trim() : '';
    if (preferredLanguage && typeof preferredLanguage === 'string') safeUpdates.preferredLanguage = preferredLanguage.trim();
    if (defaultOutputLanguage && typeof defaultOutputLanguage === 'string') safeUpdates.defaultOutputLanguage = defaultOutputLanguage.trim();

    if (isDbConnected() && mongoose.Types.ObjectId.isValid(userId)) {
      const user = await User.findByIdAndUpdate(userId, safeUpdates, { new: true });
      if (user) return res.json({ success: true, user });
    }

    const updated = localStore.updateUser(userId, safeUpdates);
    if (updated) {
      return res.json({ success: true, user: updated });
    }

    res.json({ success: true, user: { ...req.user, ...safeUpdates } });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ error: 'Email is already registered. Please sign in.' });
    }
    if (isDatabaseError(err)) return res.status(503).json({ error: 'Database service is temporarily unavailable.' });
    next(err);
  }
};

exports.changePassword = async (req, res, next) => {
  try {
    await ensureDbState(10000);
    const userId = req.user?.id || req.user?._id;
    const { currentPassword, newPassword } = getBody(req);
    if (!currentPassword || typeof currentPassword !== 'string') {
      return res.status(400).json({ error: 'Current password is required.' });
    }
    if (!newPassword || typeof newPassword !== 'string') {
      return res.status(400).json({ error: 'New password is required.' });
    }

    const pwCheck = validatePasswordStrength(newPassword);
    if (!pwCheck.valid) {
      return res.status(400).json({ error: pwCheck.message });
    }

    if (isDbConnected() && mongoose.Types.ObjectId.isValid(userId)) {
      const user = await User.findById(userId).select('+password');
      if (user) {
        if (!(await user.comparePassword(currentPassword))) {
          return res.status(401).json({ error: 'Current password is incorrect.' });
        }
        user.password = newPassword;
        await user.save();
        return res.json({ success: true, message: 'Password updated successfully.' });
      }
    }

    const localUser = localStore.findUserById(userId);
    if (localUser) {
      const match = await localStore.comparePassword(localUser, currentPassword);
      if (!match) return res.status(401).json({ error: 'Current password is incorrect.' });
      localStore.setUserPassword(userId, await bcrypt.hash(newPassword, 12));
      return res.json({ success: true, message: 'Password updated successfully.' });
    }

    res.status(404).json({ error: 'User account not found.' });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({ error: 'Email is already registered. Please sign in.' });
    }
    next(err);
  }
};

exports.logout = async (req, res) => {
  res.json({ success: true, message: 'Logged out successfully.' });
};
