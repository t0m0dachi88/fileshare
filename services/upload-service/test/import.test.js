import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import app from '../src/app.js';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { connectRedis, disconnectRedis } from '../src/config/redis.js';
import User from '../src/models/User.js';
import ImportJob from '../src/models/ImportJob.js';
import { closeImportQueue, getImportQueue } from '../src/queues/import.queue.js';
import { createImportJob } from '../src/services/import.service.js';
import {
  createMockCloudinaryStorage,
  installMockCloudinaryStorage,
} from './helpers/mockCloudinary.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE_CSV_PATH = path.join(__dirname, 'fixtures', 'sample.csv');
const TEST_RUN_ID = `phase3-${Date.now()}`;

async function registerAndLogin(baseUrl, suffix) {
  const email = `${TEST_RUN_ID}-${suffix}@example.com`;
  const password = 'StrongPassword123';

  const reg = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: `User ${suffix}`, email, password }),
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

function buildCsvFormData(content, filename = 'sample.csv', mimeType = 'text/csv', field = 'file') {
  const form = new FormData();
  const blob = new Blob([content], { type: mimeType });
  form.append(field, blob, filename);
  return form;
}

describe('Import Job Model, Cloudinary CSV Upload API & BullMQ Queue', () => {
  let server;
  let baseUrl;
  let userA;
  let userB;
  let sampleCsvBytes;
  let mockCloudinary;
  let restoreCloudinary;
  const createdJobIds = [];

  before(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-phase-3';
    process.env.MAX_FILE_SIZE_MB = '4';

    mockCloudinary = createMockCloudinaryStorage();
    restoreCloudinary = installMockCloudinaryStorage(mockCloudinary);

    const mongoUri =
      process.env.TEST_MONGODB_URI || process.env.MONGO_URI || process.env.MONGODB_URI;
    const redisUrl = process.env.TEST_REDIS_URL || process.env.REDIS_URL;

    await connectDB(mongoUri);
    await connectRedis(redisUrl);
    await Promise.all([User.init(), ImportJob.init()]);

    sampleCsvBytes = await fs.readFile(SAMPLE_CSV_PATH);

    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;

    userA = await registerAndLogin(baseUrl, 'a');
    userB = await registerAndLogin(baseUrl, 'b');
  });

  after(async () => {
    if (restoreCloudinary) restoreCloudinary();

    const queue = getImportQueue();
    for (const jobId of createdJobIds) {
      const bullJob = await queue.getJob(jobId);
      if (bullJob) await bullJob.remove();
    }

    await ImportJob.deleteMany({ user: { $in: [userA?.userId, userB?.userId].filter(Boolean) } });
    await User.deleteMany({ email: { $regex: `^${TEST_RUN_ID}` } });

    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await closeImportQueue();
    await disconnectRedis();
    await disconnectDB();
  });

  it('uploads a valid CSV to Cloudinary (private raw), creates MongoDB ImportJob, queues BullMQ job, and returns 202 immediately', async () => {
    const t0 = performance.now();
    const res = await fetch(`${baseUrl}/api/imports`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userA.token}` },
      body: buildCsvFormData(sampleCsvBytes, 'contacts.csv', 'text/csv'),
    });
    const elapsedMs = performance.now() - t0;

    assert.equal(res.status, 202);
    assert.ok(elapsedMs < 2000, `Expected immediate 202 response, took ${elapsedMs} ms`);

    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.message, 'Import job queued successfully');
    assert.ok(body.data.jobId);
    assert.equal(body.data.status, 'pending');
    assert.equal('cloudinaryPublicId' in body.data, false);

    const jobId = body.data.jobId;
    createdJobIds.push(jobId);

    // Verify MongoDB ImportJob stores Cloudinary metadata, not CSV contents.
    const dbJob = await ImportJob.findById(jobId);
    assert.ok(dbJob);
    assert.equal(dbJob.user.toString(), userA.userId);
    assert.equal(dbJob.originalFilename, 'contacts.csv');
    assert.equal(dbJob.cloudinaryResourceType, 'raw');
    assert.equal(dbJob.cloudinaryDeliveryType, 'private');
    assert.ok(dbJob.cloudinaryPublicId.endsWith('.csv'));
    assert.equal(dbJob.fileSizeBytes, sampleCsvBytes.length);
    assert.equal(dbJob.status, 'pending');
    assert.ok(mockCloudinary.assets.has(dbJob.cloudinaryPublicId));

    // Verify BullMQ job in Redis uses MongoDB jobId and retry options.
    const queue = getImportQueue();
    const bullJob = await queue.getJob(jobId);
    assert.ok(bullJob, 'Expected BullMQ job to exist in Redis');
    assert.equal(bullJob.id, jobId);
    assert.equal(bullJob.data.importJobId, jobId);
    assert.equal(bullJob.data.userId, userA.userId);
    assert.equal(bullJob.opts.attempts, 3);
    assert.deepEqual(bullJob.opts.backoff, { type: 'exponential', delay: 2000 });

    // Verify GET /api/imports/:jobId returns status fields and hides Cloudinary publicId.
    const statusRes = await fetch(`${baseUrl}/api/imports/${jobId}`, {
      headers: { Authorization: `Bearer ${userA.token}` },
    });
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json();
    assert.equal(statusBody.success, true);
    assert.equal(statusBody.data.jobId, jobId);
    assert.equal(statusBody.data.originalFilename, 'contacts.csv');
    assert.equal(statusBody.data.status, 'pending');
    assert.equal(statusBody.data.progressPercentage, 0);
    assert.equal(statusBody.data.completedAt, null);
    assert.equal('cloudinaryPublicId' in statusBody.data, false);
  });

  it('rejects CSV upload without authentication (401 Unauthorized)', async () => {
    const res = await fetch(`${baseUrl}/api/imports`, {
      method: 'POST',
      body: buildCsvFormData(sampleCsvBytes),
    });
    assert.equal(res.status, 401);
  });

  it('rejects upload without a file (400 Bad Request)', async () => {
    const res = await fetch(`${baseUrl}/api/imports`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userA.token}` },
      body: new FormData(),
    });
    assert.equal(res.status, 400);
  });

  it('rejects non-CSV, binary, and empty files with 400 without uploading to Cloudinary', async () => {
    const beforeCount = mockCloudinary.assets.size;

    for (const [content, name, mime] of [
      ['a,b\n1,2\n', 'notes.txt', 'text/plain'],
      ['a,b\n1,2\n', 'fake.csv', 'image/png'],
      [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a]), 'bin.csv', 'text/csv'],
      ['', 'empty.csv', 'text/csv'],
    ]) {
      const res = await fetch(`${baseUrl}/api/imports`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${userA.token}` },
        body: buildCsvFormData(content, name, mime),
      });
      assert.equal(res.status, 400, `Expected 400 for ${name}`);
    }

    assert.equal(mockCloudinary.assets.size, beforeCount);
  });

  it('rejects oversized file (> 4 MB Vercel-safe limit) with 413 Payload Too Large', async () => {
    const oversized = Buffer.alloc(4 * 1024 * 1024 + 1024, 'a');
    const res = await fetch(`${baseUrl}/api/imports`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userA.token}` },
      body: buildCsvFormData(oversized, 'huge.csv', 'text/csv'),
    });
    assert.equal(res.status, 413);
  });

  it('returns 502 and creates no ImportJob when Cloudinary upload fails', async () => {
    const jobsBefore = await ImportJob.countDocuments({ user: userA.userId });

    await assert.rejects(
      () =>
        createImportJob({
          userId: userA.userId,
          file: { originalname: 'cloud-fail.csv', buffer: sampleCsvBytes },
          storage: {
            ...mockCloudinary,
            async uploadCsvBuffer() {
              throw new Error('Cloudinary 500 error');
            },
          },
        }),
      (err) => err.statusCode === 502
    );

    const jobsAfter = await ImportJob.countDocuments({ user: userA.userId });
    assert.equal(jobsAfter, jobsBefore);
  });

  it('isolates import history & job status per user and paginates newest-first', async () => {
    for (const name of ['second.csv', 'third.csv']) {
      const r = await fetch(`${baseUrl}/api/imports`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${userA.token}` },
        body: buildCsvFormData(sampleCsvBytes, name, 'text/csv'),
      });
      assert.equal(r.status, 202);
      createdJobIds.push((await r.json()).data.jobId);
    }

    const rB = await fetch(`${baseUrl}/api/imports`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userB.token}` },
      body: buildCsvFormData(sampleCsvBytes, 'userB.csv', 'text/csv'),
    });
    assert.equal(rB.status, 202);
    const jobB = (await rB.json()).data.jobId;
    createdJobIds.push(jobB);

    const page1Res = await fetch(`${baseUrl}/api/imports?page=1&limit=2`, {
      headers: { Authorization: `Bearer ${userA.token}` },
    });
    assert.equal(page1Res.status, 200);
    const page1 = (await page1Res.json()).data;
    assert.equal(page1.jobs.length, 2);
    assert.equal(page1.pagination.total, 3);
    assert.equal(page1.pagination.totalPages, 2);
    assert.equal(page1.jobs[0].originalFilename, 'third.csv');
    assert.equal(page1.jobs[1].originalFilename, 'second.csv');
    assert.equal('cloudinaryPublicId' in page1.jobs[0], false);

    // User A cannot access User B's job -> 404 Not Found
    const crossAccess = await fetch(`${baseUrl}/api/imports/${jobB}`, {
      headers: { Authorization: `Bearer ${userA.token}` },
    });
    assert.equal(crossAccess.status, 404);

    // Invalid ObjectId -> 404 Not Found
    const badId = await fetch(`${baseUrl}/api/imports/not-an-objectid`, {
      headers: { Authorization: `Bearer ${userA.token}` },
    });
    assert.equal(badId.status, 404);
  });

  it('deletes Cloudinary asset and marks job failed when BullMQ queue submission fails', async () => {
    await assert.rejects(
      () =>
        createImportJob({
          userId: userA.userId,
          file: { originalname: 'queue-fail.csv', buffer: sampleCsvBytes },
          storage: mockCloudinary,
          enqueue: async () => {
            throw new Error('Simulated Upstash Redis outage');
          },
        }),
      (err) => err.statusCode === 503
    );

    const failedJob = await ImportJob.findOne({
      user: userA.userId,
      originalFilename: 'queue-fail.csv',
    });
    assert.ok(failedJob);
    assert.equal(failedJob.status, 'failed');
    assert.match(failedJob.error, /enqueue/i);
    assert.equal(failedJob.completedAt, null);

    // Uploaded Cloudinary asset must be cleaned up on queue failure.
    assert.equal(mockCloudinary.assets.has(failedJob.cloudinaryPublicId), false);
    assert.ok(mockCloudinary.deleted.includes(failedJob.cloudinaryPublicId));
  });
});
