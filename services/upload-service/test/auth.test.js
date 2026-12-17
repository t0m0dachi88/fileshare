import 'dotenv/config';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import app from '../src/app.js';
import { connectDB, disconnectDB } from '../src/config/db.js';
import User from '../src/models/User.js';

const TEST_RUN_ID = `phase2-${Date.now()}`;
const TEST_EMAIL = `${TEST_RUN_ID}@example.com`;
const TEST_PASSWORD = 'StrongPassword123';

describe('Phase 2: Authentication API', () => {
  let server;
  let baseUrl;
  let registeredUserId;
  let authToken;

  before(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-phase-2';
    process.env.JWT_EXPIRES_IN = '1h';

    const mongoUri =
      process.env.TEST_MONGODB_URI || process.env.MONGO_URI || process.env.MONGODB_URI;
    await connectDB(mongoUri);
    await User.init(); // Ensure unique email index is built before tests run.

    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await User.deleteMany({ email: { $regex: `^${TEST_RUN_ID}` } });
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await disconnectDB();
  });

  it('1. registers a new user, hashes password in MongoDB, and never exposes password', async () => {
    const res = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '  Irfan  ',
        email: `  ${TEST_EMAIL.toUpperCase()}  `,
        password: TEST_PASSWORD,
      }),
    });

    assert.equal(res.status, 201);
    const body = await res.json();
    assert.ok(body.user.id);
    assert.equal(body.user.name, 'Irfan');
    assert.equal(body.user.email, TEST_EMAIL);
    assert.ok(body.user.createdAt);
    assert.equal('password' in body.user, false);

    registeredUserId = body.user.id;

    // Verify password is stored as a bcrypt hash in MongoDB, not plaintext.
    const storedWithPassword = await User.findById(registeredUserId).select('+password');
    assert.ok(storedWithPassword.password);
    assert.notEqual(storedWithPassword.password, TEST_PASSWORD);
    assert.match(storedWithPassword.password, /^\$2[aby]\$/);

    // Verify default Mongoose queries exclude the password field.
    const storedDefault = await User.findById(registeredUserId);
    assert.equal(storedDefault.password, undefined);

    // Verify unique email index exists on the collection.
    const indexes = await User.collection.indexes();
    assert.ok(indexes.some((idx) => idx.key?.email === 1 && idx.unique === true));
  });

  it('2. rejects registration with an existing email (409 Conflict)', async () => {
    const res = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Another User',
        email: TEST_EMAIL.toUpperCase(),
        password: TEST_PASSWORD,
      }),
    });

    assert.equal(res.status, 409);
    const body = await res.json();
    assert.match(body.error, /already registered/i);
  });

  it('3. rejects registration with missing fields (400 Bad Request)', async () => {
    const payloads = [
      { email: `${TEST_RUN_ID}-a@example.com`, password: TEST_PASSWORD },
      { name: 'Irfan', password: TEST_PASSWORD },
      { name: 'Irfan', email: `${TEST_RUN_ID}-b@example.com` },
      {},
    ];

    for (const payload of payloads) {
      const res = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.ok(body.error);
    }
  });

  it('4. rejects registration with an invalid email (400 Bad Request)', async () => {
    for (const badEmail of ['not-an-email', 'user@', '@example.com', 'user@domain', 'a b@example.com']) {
      const res = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Irfan',
          email: badEmail,
          password: TEST_PASSWORD,
        }),
      });
      assert.equal(res.status, 400, `Expected 400 for email "${badEmail}"`);
    }
  });

  it('5. rejects registration with a short password (< 8 characters) (400 Bad Request)', async () => {
    const res = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Irfan',
        email: `${TEST_RUN_ID}-short@example.com`,
        password: 'short77',
      }),
    });

    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.error, /at least 8/i);
  });

  it('6. logs in with correct credentials and returns JWT without password hash', async () => {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: TEST_EMAIL,
        password: TEST_PASSWORD,
      }),
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(typeof body.token, 'string');
    assert.ok(body.token.length > 0);
    assert.equal(body.user.id, registeredUserId);
    assert.equal(body.user.email, TEST_EMAIL);
    assert.equal('password' in body.user, false);

    authToken = body.token;
  });

  it('7. rejects login with incorrect credentials (401 Unauthorized)', async () => {
    const wrongPass = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: TEST_EMAIL,
        password: 'WrongPassword999',
      }),
    });
    assert.equal(wrongPass.status, 401);

    const unknownEmail = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: `${TEST_RUN_ID}-missing@example.com`,
        password: TEST_PASSWORD,
      }),
    });
    assert.equal(unknownEmail.status, 401);
  });

  it('8. rejects /api/auth/me without a token (401 Unauthorized)', async () => {
    const res = await fetch(`${baseUrl}/api/auth/me`);
    assert.equal(res.status, 401);
  });

  it('9. rejects /api/auth/me with an invalid token (401 Unauthorized)', async () => {
    const res = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: 'Bearer not.a.valid.jwt' },
    });
    assert.equal(res.status, 401);
  });

  it('10. rejects /api/auth/me with an expired token (401 Unauthorized)', async () => {
    const expiredToken = jwt.sign(
      { sub: registeredUserId },
      process.env.JWT_SECRET,
      { expiresIn: -10 }
    );

    const res = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${expiredToken}` },
    });
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.match(body.error, /expired/i);
  });

  it('11. allows /api/auth/me with a valid token and returns user profile without password', async () => {
    const res = await fetch(`${baseUrl}/api/auth/me?userId=000000000000000000000000`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.user.id, registeredUserId);
    assert.equal(body.user.name, 'Irfan');
    assert.equal(body.user.email, TEST_EMAIL);
    assert.equal('password' in body.user, false);
  });
});
