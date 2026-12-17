import 'dotenv/config';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import app from '../src/app.js';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { connectRedis, createRedisConnection, disconnectRedis } from '../src/config/redis.js';
import User from '../src/models/User.js';
import ImportJob from '../src/models/ImportJob.js';
import ImportedRecord from '../src/models/ImportedRecord.js';
import { closeImportQueue, getImportQueue } from '../src/queues/import.queue.js';
import { startImportWorker } from '../src/workers/import.worker.js';
import {
  createMockCloudinaryStorage,
  installMockCloudinaryStorage,
} from './helpers/mockCloudinary.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, 'fixtures');
const TEST_RUN_ID = `phase4-${Date.now()}`;

function buildCsvFormData(content, filename) {
  const form = new FormData();
  form.append('file', new Blob([content], { type: 'text/csv' }), filename);
  return form;
}

async function waitForJobTerminalState(baseUrl, token, jobId, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const res = await fetch(`${baseUrl}/api/imports/${jobId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(res.status, 200);
    const { data } = await res.json();

    if (data.status === 'completed' || data.status === 'failed') {
      return { data };
    }

    await new Promise((r) => setTimeout(r, 40));
  }

  throw new Error(`Timed out waiting for job ${jobId} to reach terminal state.`);
}

async function registerAndLogin(baseUrl, suffix) {
  const email = `${TEST_RUN_ID}-${suffix}@example.com`;
  const password = 'StrongPassword123';

  const reg = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: `Worker User ${suffix}`, email, password }),
  });
  assert.equal(reg.status, 201);

  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(login.status, 200);
  const body = await login.json();
  return { token: body.token, userId: body.user.id };
}

function waitForStdoutMatch(child, regex, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for ${regex}. Output:\n${buffer}`));
    }, timeoutMs);

    const onData = (chunk) => {
      buffer += chunk.toString();
      if (regex.test(buffer)) {
        clearTimeout(timer);
        child.stdout.off('data', onData);
        resolve(buffer);
      }
    };

    child.stdout.on('data', onData);
    child.stderr.on('data', (chunk) => {
      buffer += chunk.toString();
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Process exited early with code ${code}. Output:\n${buffer}`));
    });
  });
}

describe('Background Worker & Streaming Cloudinary CSV Processing', () => {
  let server;
  let baseUrl;
  let workerHandle;
  let workerRedis;
  let mockCloudinary;
  let restoreCloudinary;
  let user;
  const createdJobIds = [];

  before(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-phase-4';
    process.env.MAX_FILE_SIZE_MB = '4';
    process.env.IMPORT_BATCH_SIZE = '5';

    mockCloudinary = createMockCloudinaryStorage();
    restoreCloudinary = installMockCloudinaryStorage(mockCloudinary);

    const mongoUri =
      process.env.TEST_MONGODB_URI || process.env.MONGO_URI || process.env.MONGODB_URI;
    const redisUrl = process.env.TEST_REDIS_URL || process.env.REDIS_URL;

    await connectDB(mongoUri);
    await connectRedis(redisUrl);
    await Promise.all([User.init(), ImportJob.init(), ImportedRecord.init()]);

    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;

    user = await registerAndLogin(baseUrl, 'main');

    workerRedis = createRedisConnection(redisUrl);
    await workerRedis.connect();
    workerHandle = startImportWorker({ connection: workerRedis });
  });

  after(async () => {
    if (workerHandle) await workerHandle.close();
    if (workerRedis && workerRedis.status !== 'end') {
      await workerRedis.quit().catch(() => workerRedis.disconnect());
    }
    if (restoreCloudinary) restoreCloudinary();

    const queue = getImportQueue();
    for (const jobId of createdJobIds) {
      const bullJob = await queue.getJob(jobId);
      if (bullJob) await bullJob.remove();
    }

    if (user?.userId) {
      await ImportedRecord.deleteMany({ user: user.userId });
      await ImportJob.deleteMany({ user: user.userId });
    }
    await User.deleteMany({ email: { $regex: `^${TEST_RUN_ID}` } });

    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await closeImportQueue();
    await disconnectRedis();
    await disconnectDB();
  });

  it('processes valid multi-batch CSV from Cloudinary, persists records, and deletes Cloudinary asset on completion', async () => {
    const csvBytes = await fs.readFile(path.join(FIXTURES_DIR, 'valid.csv'));
    await workerHandle.worker.pause();

    let jobId;
    try {
      const uploadRes = await fetch(`${baseUrl}/api/imports`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${user.token}` },
        body: buildCsvFormData(csvBytes, 'valid.csv'),
      });
      assert.equal(uploadRes.status, 202);
      jobId = (await uploadRes.json()).data.jobId;
      createdJobIds.push(jobId);

      const pendingJob = await ImportJob.findById(jobId);
      assert.equal(pendingJob.status, 'pending');
      const publicId = pendingJob.cloudinaryPublicId;
      assert.ok(mockCloudinary.assets.has(publicId));

      workerHandle.worker.resume();

      const { data } = await waitForJobTerminalState(baseUrl, user.token, jobId);
      assert.equal(data.status, 'completed');
      assert.equal(data.totalRecords, 12);
      assert.equal(data.processedRecords, 12);
      assert.equal(data.failedRecords, 0);
      assert.equal(data.progressPercentage, 100);
      assert.ok(data.completedAt);
      assert.equal('cloudinaryPublicId' in data, false);

      const records = await ImportedRecord.find({ user: user.userId, importJob: jobId }).lean();
      assert.equal(records.length, 12);
      assert.ok(records.some((r) => r.name === 'Alice One' && r.email === 'alice1@example.com'));
      assert.equal('extra' in records[0], false);

      // Verify Cloudinary asset was downloaded securely and deleted after completion.
      assert.ok(mockCloudinary.downloads.includes(publicId));
      assert.equal(mockCloudinary.assets.has(publicId), false);
      assert.ok(mockCloudinary.deleted.includes(publicId));
    } finally {
      if (workerHandle.worker.isPaused()) workerHandle.worker.resume();
    }
  });

  it('skips invalid email rows, saves valid rows, and reports accurate counts', async () => {
    const csvBytes = await fs.readFile(path.join(FIXTURES_DIR, 'invalid-emails.csv'));
    const uploadRes = await fetch(`${baseUrl}/api/imports`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${user.token}` },
      body: buildCsvFormData(csvBytes, 'invalid-emails.csv'),
    });
    assert.equal(uploadRes.status, 202);
    const jobId = (await uploadRes.json()).data.jobId;
    createdJobIds.push(jobId);

    const { data } = await waitForJobTerminalState(baseUrl, user.token, jobId);
    assert.equal(data.status, 'completed');
    assert.equal(data.totalRecords, 5);
    assert.equal(data.processedRecords, 3);
    assert.equal(data.failedRecords, 2);
    assert.equal(data.progressPercentage, 100);

    const records = await ImportedRecord.find({ importJob: jobId }).lean();
    assert.equal(records.length, 3);
  });

  it('marks job failed on missing required columns and retains Cloudinary asset for inspection/retry', async () => {
    const csvBytes = await fs.readFile(path.join(FIXTURES_DIR, 'missing-columns.csv'));
    const uploadRes = await fetch(`${baseUrl}/api/imports`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${user.token}` },
      body: buildCsvFormData(csvBytes, 'missing-columns.csv'),
    });
    assert.equal(uploadRes.status, 202);
    const jobId = (await uploadRes.json()).data.jobId;
    createdJobIds.push(jobId);

    const { data } = await waitForJobTerminalState(baseUrl, user.token, jobId);
    assert.equal(data.status, 'failed');
    assert.match(data.error, /Missing required CSV column/i);
    assert.equal(data.completedAt, null);

    // Cloudinary asset is NOT deleted on failure.
    const dbJob = await ImportJob.findById(jobId);
    assert.ok(mockCloudinary.assets.has(dbJob.cloudinaryPublicId));
    assert.equal(await ImportedRecord.countDocuments({ importJob: jobId }), 0);
  });

  it('handles empty CSV safely (0-byte rejected 400; header-only completes with 0 records)', async () => {
    const zeroRes = await fetch(`${baseUrl}/api/imports`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${user.token}` },
      body: buildCsvFormData('', 'zero.csv'),
    });
    assert.equal(zeroRes.status, 400);

    const headerOnly = await fs.readFile(path.join(FIXTURES_DIR, 'empty-header-only.csv'));
    const uploadRes = await fetch(`${baseUrl}/api/imports`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${user.token}` },
      body: buildCsvFormData(headerOnly, 'empty-header-only.csv'),
    });
    assert.equal(uploadRes.status, 202);
    const jobId = (await uploadRes.json()).data.jobId;
    createdJobIds.push(jobId);

    const { data } = await waitForJobTerminalState(baseUrl, user.token, jobId);
    assert.equal(data.status, 'completed');
    assert.equal(data.totalRecords, 0);
    assert.equal(data.processedRecords, 0);
    assert.equal(data.failedRecords, 0);
    assert.equal(data.progressPercentage, 100);
  });

  it('skips malformed rows without crashing the job and imports valid rows', async () => {
    const csvBytes = await fs.readFile(path.join(FIXTURES_DIR, 'malformed-rows.csv'));
    const uploadRes = await fetch(`${baseUrl}/api/imports`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${user.token}` },
      body: buildCsvFormData(csvBytes, 'malformed-rows.csv'),
    });
    assert.equal(uploadRes.status, 202);
    const jobId = (await uploadRes.json()).data.jobId;
    createdJobIds.push(jobId);

    const { data } = await waitForJobTerminalState(baseUrl, user.token, jobId);
    assert.equal(data.status, 'completed');
    assert.equal(data.totalRecords, 5);
    assert.equal(data.processedRecords, 2);
    assert.equal(data.failedRecords, 3);
    assert.equal(await ImportedRecord.countDocuments({ importJob: jobId }), 2);
  });

  it('API remains responsive while worker processes a larger multi-batch CSV', async () => {
    const lines = ['name,email'];
    for (let i = 1; i <= 150; i++) {
      lines.push(`Person ${i},person${i}@example.com`);
    }

    const uploadRes = await fetch(`${baseUrl}/api/imports`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${user.token}` },
      body: buildCsvFormData(lines.join('\n'), 'batch-150.csv'),
    });
    assert.equal(uploadRes.status, 202);
    const jobId = (await uploadRes.json()).data.jobId;
    createdJobIds.push(jobId);

    const [healthRes, historyRes] = await Promise.all([
      fetch(`${baseUrl}/health`),
      fetch(`${baseUrl}/api/imports`, {
        headers: { Authorization: `Bearer ${user.token}` },
      }),
    ]);
    assert.equal(healthRes.status, 200);
    assert.equal(historyRes.status, 200);

    const { data } = await waitForJobTerminalState(baseUrl, user.token, jobId);
    assert.equal(data.status, 'completed');
    assert.equal(data.totalRecords, 150);
    assert.equal(data.processedRecords, 150);
    assert.equal(data.failedRecords, 0);
  });

  it('API server and worker boot independently as separate OS processes and shut down gracefully on SIGTERM', async () => {
    const sharedEnv = {
      ...process.env,
      PORT: '3499',
      MONGO_URI: process.env.TEST_MONGODB_URI || process.env.MONGO_URI || process.env.MONGODB_URI,
      REDIS_URL: process.env.TEST_REDIS_URL || process.env.REDIS_URL,
      JWT_SECRET: process.env.JWT_SECRET,
      IMPORT_BATCH_SIZE: '5',
    };

    const projectRoot = path.resolve(__dirname, '..');
    const apiProc = spawn(process.execPath, ['src/server.js'], {
      cwd: projectRoot,
      env: sharedEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const workerProc = spawn(process.execPath, ['src/workers/import.worker.js'], {
      cwd: projectRoot,
      env: sharedEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    try {
      await Promise.all([
        waitForStdoutMatch(apiProc, /Listening on http:\/\/localhost:3499/),
        waitForStdoutMatch(workerProc, /Listening on queue "csv-import"/),
      ]);

      const healthRes = await fetch('http://127.0.0.1:3499/health');
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.services.mongodb, 'connected');
      assert.equal(health.services.redis, 'ready');
    } finally {
      apiProc.kill('SIGTERM');
      workerProc.kill('SIGTERM');
      await Promise.all([
        new Promise((r) => apiProc.once('exit', r)),
        new Promise((r) => workerProc.once('exit', r)),
      ]);
    }
  });
});
