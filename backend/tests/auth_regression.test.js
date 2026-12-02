/**
 * auth_regression.test.js
 * Comprehensive 12-Scenario Authentication Regression & Security Test Suite
 */
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test_secret_for_automated_testing_32chars_long';
process.env.ALLOW_DEMO_MODE = 'true';
jest.setTimeout(30000);

const request = require('supertest');
const mongoose = require('mongoose');
const app = require('../server');
const { User } = require('../models');
const { resolveMongoUri, maskMongoUri } = require('../utils/dbSync');

describe('Notivexa Auth Regression & HTTP 500 Prevention Suite (12 Scenarios)', () => {
  const uniqueEmail = `auth_reg_${Date.now()}@notivexa.test`;
  const validPassword = 'SecurePass99!';
  let authToken = '';
  let userId = '';

  beforeAll(async () => {
    if (mongoose.connection.readyState === 2) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 4000);
        mongoose.connection.once('connected', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  });

  it('1. New user signup succeeds with 201, returns JWT token, and hides password hash', async () => {
    const res = await request(app)
      .post('/api/auth/register')
      .send({
        name: 'Regression Student',
        email: uniqueEmail,
        password: validPassword,
        institution: 'Pune University'
      });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(typeof res.body.token).toBe('string');
    expect(res.body.user.email).toBe(uniqueEmail.toLowerCase());
    expect(res.body.user.role).toBe('student');
    expect(res.body.user.password).toBeUndefined();
    expect(res.body.user.passwordHash).toBeUndefined();

    authToken = res.body.token;
    userId = res.body.user._id || res.body.user.id;
  });

  it('2. Signup with an existing email rejects with 409 Conflict', async () => {
    const res = await request(app)
      .post('/api/auth/register')
      .send({
        name: 'Duplicate Attempt',
        email: uniqueEmail,
        password: validPassword
      });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/already registered/i);
  });

  it('3. Signup with invalid email rejects with 400 Bad Request', async () => {
    const res = await request(app)
      .post('/api/auth/register')
      .send({
        name: 'Invalid Email User',
        email: 'invalid-email-format',
        password: validPassword
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/valid email/i);
  });

  it('4. Signup with missing fields, non-string payloads, or malformed JSON returns 400 (never 500)', async () => {
    const missingRes = await request(app)
      .post('/api/auth/register')
      .send({ email: 'missing@test.com' });
    expect(missingRes.status).toBe(400);

    const nonStringInstRes = await request(app)
      .post('/api/auth/register')
      .send({
        name: 'Type Check Student',
        email: `typecheck_${Date.now()}@notivexa.test`,
        password: validPassword,
        institution: { bad: 'object' },
        preferredLanguage: 12345
      });
    expect(nonStringInstRes.status).toBe(201);

    const badJsonRes = await request(app)
      .post('/api/auth/register')
      .set('Content-Type', 'application/json')
      .send('{ invalid json');
    expect(badJsonRes.status).toBe(400);
    expect(badJsonRes.body.error).toMatch(/invalid json/i);
  });

  it('5. Login with valid credentials succeeds with 200 and returns JWT', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({
        email: uniqueEmail,
        password: validPassword
      });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(typeof res.body.token).toBe('string');
    expect(res.body.user.email).toBe(uniqueEmail.toLowerCase());
    expect(res.body.user.password).toBeUndefined();
    authToken = res.body.token;
  });

  it('6. Login with incorrect password or NoSQL object injection fails safely with 401/400 (never 500)', async () => {
    const wrongPw = await request(app)
      .post('/api/auth/login')
      .send({
        email: uniqueEmail,
        password: 'WrongPassword99!'
      });
    expect(wrongPw.status).toBe(401);
    expect(wrongPw.body.error).toMatch(/invalid email or password/i);

    // Non-string password injection payload must return 400, NOT throw bcrypt Illegal arguments 500
    const nosqlPw = await request(app)
      .post('/api/auth/login')
      .send({
        email: uniqueEmail,
        password: { $ne: '' }
      });
    expect(nosqlPw.status).toBe(400);

    // Legacy user document missing password hash must return false from comparePassword (never 500)
    const dummyUser = new User({ name: 'Legacy', email: 'legacy@test.com', password: 'TempPassword12!' });
    dummyUser.password = undefined;
    await expect(dummyUser.comparePassword('TempPassword12!')).resolves.toBe(false);
  });

  it('7. Login with an unregistered email fails with 401 Unauthorized', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({
        email: `unregistered_${Date.now()}@notivexa.test`,
        password: validPassword
      });

    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/invalid email or password/i);
  });

  it('8. Logout succeeds with 200', async () => {
    const res = await request(app)
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${authToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('9. Access protected routes without a token or with malformed token rejects with 401', async () => {
    const noToken = await request(app).get('/api/auth/profile');
    expect(noToken.status).toBe(401);

    const badToken = await request(app)
      .get('/api/auth/profile')
      .set('Authorization', 'Bearer invalid.jwt.token');
    expect(badToken.status).toBe(401);
  });

  it('10. Access protected routes with a valid token succeeds with 200', async () => {
    const res = await request(app)
      .get('/api/auth/profile')
      .set('Authorization', `Bearer ${authToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.user.email).toBe(uniqueEmail.toLowerCase());
    expect((res.body.user._id || res.body.user.id).toString()).toBe(userId.toString());
  });

  it('11. Database connection failure returns 503 cleanly (never 500, no leaked credentials, no localhost in prod)', async () => {
    // Verify credential masking helper hides DB passwords in logs
    const masked = maskMongoUri('mongodb+srv://dbuser:SuperSecretPass@cluster0.example.mongodb.net/notivexa');
    expect(masked).not.toContain('SuperSecretPass');
    expect(masked).not.toContain('dbuser');
    expect(masked).toContain('***:***@cluster0.example.mongodb.net');

    // Verify production never resolves localhost URI
    const origEnv = process.env.NODE_ENV;
    const origUri = process.env.MONGODB_URI;
    try {
      process.env.NODE_ENV = 'production';
      process.env.MONGODB_URI = 'mongodb://localhost:27017/notivexa';
      expect(resolveMongoUri()).toBeNull();
    } finally {
      process.env.NODE_ENV = origEnv;
      process.env.MONGODB_URI = origUri;
    }

    // Simulate transient MongoServerSelectionError during DB query
    if (mongoose.connection.readyState === 1) {
      const dbErr = new Error('Server selection timed out');
      dbErr.name = 'MongoServerSelectionError';
      const spy = jest.spyOn(User, 'findOne').mockReturnValueOnce({
        select: jest.fn().mockRejectedValueOnce(dbErr)
      });
      try {
        const res = await request(app)
          .post('/api/auth/login')
          .send({ email: uniqueEmail, password: validPassword });
        expect(res.status).toBe(503);
        expect(res.body.error).toMatch(/unavailable/i);
      } finally {
        spy.mockRestore();
      }
    }
  });

  it('12. Server restart simulation: persistent JWT_SECRET keeps tokens and user accounts working', async () => {
    // Re-import auth middleware and controller on a clean module cache while preserving JWT_SECRET & DB/store
    let freshApp;
    jest.isolateModules(() => {
      process.env.NODE_ENV = 'test';
      process.env.JWT_SECRET = 'test_secret_for_automated_testing_32chars_long';
      freshApp = require('../server');
    });

    const profileRes = await request(freshApp)
      .get('/api/auth/profile')
      .set('Authorization', `Bearer ${authToken}`);

    expect(profileRes.status).toBe(200);
    expect(profileRes.body.user.email).toBe(uniqueEmail.toLowerCase());

    const reLoginRes = await request(freshApp)
      .post('/api/auth/login')
      .send({ email: uniqueEmail, password: validPassword });

    expect(reLoginRes.status).toBe(200);
    expect(typeof reLoginRes.body.token).toBe('string');
  });
});
