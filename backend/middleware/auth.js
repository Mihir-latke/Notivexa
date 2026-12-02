const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const { User } = require('../models');
const localStore = require('../utils/localStore');

function getJwtSecret() {
  if (process.env.JWT_SECRET && process.env.JWT_SECRET !== 'notivexa_secret' && process.env.JWT_SECRET.trim().length >= 16) {
    return process.env.JWT_SECRET;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('FATAL: JWT_SECRET must be securely configured with at least 32 characters in production.');
  }
  return 'notivexa_dev_jwt_secret_key_minimum_32_characters_for_local_testing';
}

function signToken(userId) {
  const secret = getJwtSecret();
  return jwt.sign({ id: userId.toString() }, secret, { expiresIn: '7d' });
}

function signMfaToken(userId) {
  const secret = getJwtSecret();
  return jwt.sign({ id: userId.toString(), purpose: 'mfa_verification' }, secret, { expiresIn: '5m' });
}

function verifyMfaToken(token) {
  try {
    const secret = getJwtSecret();
    const decoded = jwt.verify(token, secret);
    if (decoded && decoded.id && decoded.purpose === 'mfa_verification') {
      return decoded;
    }
  } catch (err) {
    return null;
  }
  return null;
}

const authenticate = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Authentication required. No token provided.' });
    }

    const token = authHeader.split(' ')[1];
    if (!token) {
      return res.status(401).json({ error: 'Malformed authorization token.' });
    }

    const secret = getJwtSecret();
    const decoded = jwt.verify(token, secret);

    if (decoded && decoded.purpose === 'mfa_verification') {
      return res.status(401).json({ error: 'Two-factor authentication required. Incomplete authentication.' });
    }

    if (!decoded || !decoded.id) {
      return res.status(401).json({ error: 'Invalid token payload.' });
    }

    // Ensure DB state before checking MongoDB
    const { ensureDbState } = require('../utils/dbSync');
    const dbReady = await ensureDbState(6000);

    // 1. Check MongoDB if connected
    if (dbReady && mongoose.connection.readyState === 1) {
      try {
        const user = await User.findById(decoded.id);
        if (user) {
          if (!user.isActive) {
            return res.status(403).json({ error: 'Account has been deactivated.' });
          }
          req.user = user;
          return next();
        }
      } catch (err) {
        console.warn('[Auth Middleware DB Lookup Error]', err.name, err.message);
        if (process.env.NODE_ENV === 'production' && process.env.ALLOW_DEMO_MODE !== 'true') {
          return res.status(503).json({ error: 'Database service temporarily unavailable.' });
        }
      }
    } else if (process.env.NODE_ENV === 'production' && process.env.ALLOW_DEMO_MODE !== 'true') {
      return res.status(503).json({ error: 'Database connection is not ready. Please try again.' });
    }

    // 2. Check local store fallback (non-production or explicit demo mode)
    const localUser = localStore.findUserById(decoded.id);
    if (localUser) {
      if (!localUser.isActive) {
        return res.status(403).json({ error: 'Account has been deactivated.' });
      }
      const safe = { ...localUser };
      delete safe.passwordHash;
      req.user = safe;
      return next();
    }

    // 3. User could not be mapped to any active account - STRICTLY REJECT (IDOR/Security fix)
    return res.status(401).json({ error: 'User account not found or session has expired. Please sign in again.' });
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      console.info('[Auth JWT] Expired token rejected');
      return res.status(401).json({ error: 'Authentication session expired. Please sign in again.' });
    }
    if (err.name === 'JsonWebTokenError') {
      console.warn('[Auth JWT] Invalid token rejected:', err.message);
      return res.status(401).json({ error: 'Invalid authentication token.' });
    }
    console.error('[Auth Middleware Unexpected Error]', err.name, err.message);
    return res.status(500).json({ error: 'Authentication verification failure.' });
  }
};

/**
 * Role-Based Access Control (RBAC) middleware: Enforces role permissions.
 * Protects admin and teacher functions from unauthorized access or privilege escalation.
 */
function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    const userRole = req.user.role || 'student';
    if (!roles.includes(userRole)) {
      return res.status(403).json({ error: 'Access denied: Insufficient role permissions.' });
    }
    next();
  };
}

const requireAdmin = requireRole('admin');
const requireTeacher = requireRole('teacher', 'admin');

module.exports = {
  authenticate,
  requireRole,
  requireAdmin,
  requireTeacher,
  getJwtSecret,
  signToken,
  signMfaToken,
  verifyMfaToken
};
