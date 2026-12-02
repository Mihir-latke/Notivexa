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
            const otp = generateOtp();
            const otpHash = hashOtp(otp);
            user.mfaOtp = otpHash;
            user.mfaOtpExpires = new Date(Date.now() + 5 * 60 * 1000);
            await user.save();

            const emailRes = await emailService.sendMfaOtp(normEmail, user.name, otp);
            if (!emailRes.success && process.env.NODE_ENV !== 'test') {
              user.mfaOtp = undefined;
              user.mfaOtpExpires = undefined;
              await user.save().catch(() => {});
              console.error(`[Auth Login MFA Email Error] ${maskEmail(normEmail)}: ${emailRes.error}`);
              return res.status(503).json({ error: emailRes.error || 'Email service is temporarily unavailable to send verification code.' });
            }

            const tempToken = signMfaToken(user._id);
            return res.json({
              success: true,
              mfaRequired: true,
              tempToken,
              email: maskEmail(normEmail),
              message: 'Two-factor authentication code sent to your email.'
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
                const otp = generateOtp();
                const otpHash = hashOtp(otp);
                syncedUser.mfaOtp = otpHash;
                syncedUser.mfaOtpExpires = new Date(Date.now() + 5 * 60 * 1000);
                await syncedUser.save();

                const emailRes = await emailService.sendMfaOtp(normEmail, syncedUser.name, otp);
                if (!emailRes.success && process.env.NODE_ENV !== 'test') {
                  return res.status(503).json({ error: emailRes.error || 'Email service is temporarily unavailable to send verification code.' });
                }

                const tempToken = signMfaToken(syncedUser._id);
                return res.json({
                  success: true,
                  mfaRequired: true,
                  tempToken,
                  email: maskEmail(normEmail),
                  message: 'Two-factor authentication code sent to your email.'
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
            const otp = generateOtp();
            const otpHash = hashOtp(otp);
            localStore.setMfaOtp(localUser._id || localUser.id, otpHash, new Date(Date.now() + 5 * 60 * 1000));
            const emailRes = await emailService.sendMfaOtp(normEmail, localUser.name, otp);
            if (!emailRes.success && process.env.NODE_ENV !== 'test') {
              return res.status(503).json({ error: emailRes.error || 'Email service is temporarily unavailable to send verification code.' });
            }

            const tempToken = signMfaToken(localUser._id || localUser.id);
            return res.json({
              success: true,
              mfaRequired: true,
              tempToken,
              email: maskEmail(normEmail),
              message: 'Two-factor authentication code sent to your email.'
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
          const otp = generateOtp();
          const otpHash = hashOtp(otp);
          localStore.setMfaOtp(localUser._id || localUser.id, otpHash, new Date(Date.now() + 5 * 60 * 1000));
          const emailRes = await emailService.sendMfaOtp(normEmail, localUser.name, otp);
          if (!emailRes.success && process.env.NODE_ENV !== 'test') {
            return res.status(503).json({ error: emailRes.error || 'Email service is temporarily unavailable to send verification code.' });
          }

          const tempToken = signMfaToken(localUser._id || localUser.id);
          return res.json({
            success: true,
            mfaRequired: true,
            tempToken,
            email: maskEmail(normEmail),
            message: 'Two-factor authentication code sent to your email.'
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

    const userId = decoded.id;
    const otpHash = hashOtp(otp);
    const now = new Date();

    if (isDbConnected() && mongoose.Types.ObjectId.isValid(userId)) {
      const user = await User.findById(userId).select('+mfaOtp +mfaOtpExpires');
      if (user) {
        if (!user.mfaOtp || !user.mfaOtpExpires || user.mfaOtpExpires < now || user.mfaOtp !== otpHash) {
          return res.status(400).json({ error: 'Invalid or expired verification code.' });
        }

        user.mfaOtp = undefined;
        user.mfaOtpExpires = undefined;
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
      if (!localUser.mfaOtp || !localUser.mfaOtpExpires || new Date(localUser.mfaOtpExpires) < now || localUser.mfaOtp !== otpHash) {
        return res.status(400).json({ error: 'Invalid or expired verification code.' });
      }

      delete localUser.mfaOtp;
      delete localUser.mfaOtpExpires;
      const safe = { ...localUser };
      delete safe.passwordHash;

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
    const otp = generateOtp();
    const otpHash = hashOtp(otp);
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);

    if (isDbConnected() && mongoose.Types.ObjectId.isValid(userId)) {
      const user = await User.findById(userId);
      if (user) {
        user.mfaOtp = otpHash;
        user.mfaOtpExpires = expiresAt;
        await user.save();

        const emailRes = await emailService.sendMfaOtp(user.email, user.name, otp);
        if (!emailRes.success && process.env.NODE_ENV !== 'test') {
          user.mfaOtp = undefined;
          user.mfaOtpExpires = undefined;
          await user.save().catch(() => {});
          return res.status(503).json({ error: emailRes.error || 'Email service is temporarily unavailable to resend verification code.' });
        }

        const newTempToken = signMfaToken(user._id);
        return res.json({
          success: true,
          tempToken: newTempToken,
          email: maskEmail(user.email),
          message: 'A new verification code has been sent to your email.'
        });
      }
    }

    const localUser = localStore.findUserById(userId);
    if (localUser) {
      localStore.setMfaOtp(userId, otpHash, expiresAt);
      const emailRes = await emailService.sendMfaOtp(localUser.email, localUser.name, otp);
      if (!emailRes.success && process.env.NODE_ENV !== 'test') {
        return res.status(503).json({ error: emailRes.error || 'Email service is temporarily unavailable to resend verification code.' });
      }

      const newTempToken = signMfaToken(userId);
      return res.json({
        success: true,
        tempToken: newTempToken,
        email: maskEmail(localUser.email),
        message: 'A new verification code has been sent to your email.'
      });
    }

    return res.status(404).json({ error: 'User account not found.' });
  } catch (err) {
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
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

    let userFound = false;
    let emailResult = null;
    let mongoUserDoc = null;
    let usedLocalStore = false;

    if (isDbConnected()) {
      const user = await User.findOne({ email: normEmail });
      if (user) {
        userFound = true;
        mongoUserDoc = user;
        user.resetPasswordOtp = otpHash;
        user.resetPasswordExpires = expiresAt;
        user.resetPasswordAttempts = 0;
        await user.save();
        emailResult = await emailService.sendPasswordResetOtp(normEmail, user.name, otp);
      }
    }

    if (!userFound) {
      const localUser = localStore.findUserByEmail(normEmail);
      if (localUser) {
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

    const normEmail = email.toLowerCase().trim();
    const otpHash = hashOtp(otp);
    const now = new Date();

    if (isDbConnected()) {
      const user = await User.findOne({ email: normEmail }).select('+resetPasswordOtp +resetPasswordExpires');
      if (user) {
        if (!user.resetPasswordOtp || !user.resetPasswordExpires || user.resetPasswordExpires < now || user.resetPasswordOtp !== otpHash) {
          return res.status(400).json({ error: 'Invalid or expired verification code.' });
        }
        return res.json({ success: true, message: 'Verification code verified successfully.' });
      }
    }

    const localUser = localStore.findUserByEmail(normEmail);
    if (localUser) {
      if (!localUser.resetPasswordOtp || !localUser.resetPasswordExpires || new Date(localUser.resetPasswordExpires) < now || localUser.resetPasswordOtp !== otpHash) {
        return res.status(400).json({ error: 'Invalid or expired verification code.' });
      }
      return res.json({ success: true, message: 'Verification code verified successfully.' });
    }

    return res.status(400).json({ error: 'Invalid or expired verification code.' });
  } catch (err) {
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

    const normEmail = email.toLowerCase().trim();
    const otpHash = hashOtp(otp);
    const now = new Date();
    let updated = false;

    if (isDbConnected()) {
      const user = await User.findOne({ email: normEmail }).select('+password +resetPasswordOtp +resetPasswordExpires');
      if (user) {
        if (!user.resetPasswordOtp || !user.resetPasswordExpires || user.resetPasswordExpires < now || user.resetPasswordOtp !== otpHash) {
          return res.status(400).json({ error: 'Invalid or expired verification code.' });
        }

        user.password = newPassword;
        user.resetPasswordOtp = undefined;
        user.resetPasswordExpires = undefined;
        user.resetPasswordAttempts = 0;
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
        if (!localUser.resetPasswordOtp || !localUser.resetPasswordExpires || new Date(localUser.resetPasswordExpires) < now || localUser.resetPasswordOtp !== otpHash) {
          return res.status(400).json({ error: 'Invalid or expired verification code.' });
        }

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
