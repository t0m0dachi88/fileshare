import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { connectDB, disconnectDB } from '../src/config/db.js';
import { connectRedis, createRedisConnection, disconnectRedis } from '../src/config/redis.js';
import User from '../src/models/User.js';
import ImportJob from '../src/models/ImportJob.js';
import ImportedRecord from '../src/models/ImportedRecord.js';
import { closeImportQueue, getImportQueue } from '../src/queues/import.queue.js';
import { processImportJob, startImportWorker } from '../src/workers/import.worker.js';
import { createMockCloudinaryStorage } from './helpers/mockCloudinary.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, 'fixtures');
const TEST_RUN_ID = `phase5-${Date.now()}`;

async function createPendingImportJob(userId, mockStorage, fixtureName) {
  const bytes = await fs.readFile(path.join(FIXTURES_DIR, fixtureName));
  const publicId = `csv-imports/${userId}/${Date.now()}-${Math.random().toString(36).slice(2)}-${fixtureName}`;
  const meta = mockStorage.seedAsset(publicId, bytes);

  return ImportJob.create({
    user: userId,
    originalFilename: fixtureName,
    cloudinaryPublicId: meta.publicId,
    cloudinaryResourceType: meta.resourceType,
    cloudinaryDeliveryType: meta.deliveryType,
    fileSizeBytes: meta.bytes,
    status: 'pending',
  });
}

function makeFakeBullJob(importJob, { attemptsMade = 0, attempts = 3 } = {}) {
  const progressUpdates = [];
  return {
    id: importJob._id.toString(),
    data: {
      importJobId: importJob._id.toString(),
      userId: importJob.user.toString(),
    },
    attemptsMade,
    opts: { attempts },
    progressUpdates,
    async updateProgress(val) {
      progressUpdates.push(val);
    },
  };
}

describe('Idempotency, Retry Handling & Worker Crash Recovery (Cloudinary)', () => {
  let user;
  let mockStorage;
  const createdJobIds = [];

  before(async () => {
    process.env.IMPORT_BATCH_SIZE = '4';
    mockStorage = createMockCloudinaryStorage();

    const mongoUri =
      process.env.TEST_MONGODB_URI || process.env.MONGO_URI || process.env.MONGODB_URI;
    const redisUrl = process.env.TEST_REDIS_URL || process.env.REDIS_URL;

    await connectDB(mongoUri);
    await connectRedis(redisUrl);
    await Promise.all([User.init(), ImportJob.init(), ImportedRecord.init()]);

    user = await User.create({
      name: 'Reliability Tester',
      email: `${TEST_RUN_ID}@example.com`,
      password: 'StrongPassword123',
    });
  });

  after(async () => {
    const queue = getImportQueue();
    for (const jobId of createdJobIds) {
      const bullJob = await queue.getJob(jobId);
      if (bullJob) await bullJob.remove();
    }

    if (user?._id) {
      await ImportedRecord.deleteMany({ user: user._id });
      await ImportJob.deleteMany({ user: user._id });
    }
    await User.deleteMany({ email: { $regex: `^${TEST_RUN_ID}` } });

    await closeImportQueue();
    await disconnectRedis();
    await disconnectDB();
  });

  it('enforces compound unique index { importJob: 1, email: 1 } and allows same email across different jobs', async () => {
    const indexes = await ImportedRecord.collection.indexes();
    assert.ok(
      indexes.some(
        (idx) => idx.key?.importJob === 1 && idx.key?.email === 1 && idx.unique === true
      )
    );

    const job1 = await createPendingImportJob(user._id, mockStorage, 'valid.csv');
    const job2 = await createPendingImportJob(user._id, mockStorage, 'valid.csv');

    const res1 = await processImportJob(makeFakeBullJob(job1), { storage: mockStorage });
    const res2 = await processImportJob(makeFakeBullJob(job2), { storage: mockStorage });

    assert.equal(res1.processedRecords, 12);
    assert.equal(res2.processedRecords, 12);

    const aliceCount = await ImportedRecord.countDocuments({
      user: user._id,
      email: 'alice1@example.com',
    });
    assert.equal(aliceCount, 2);

    await assert.rejects(
      () =>
        ImportedRecord.create({
          user: user._id,
          importJob: job1._id,
          name: 'Direct Dup',
          email: 'alice1@example.com',
        }),
      (err) => err.code === 11000
    );
  });

  it('re-executing the same job twice creates no duplicates and does not overwrite existing records', async () => {
    const job = await createPendingImportJob(user._id, mockStorage, 'valid.csv');
    const validBytes = await fs.readFile(path.join(FIXTURES_DIR, 'valid.csv'));

    await processImportJob(makeFakeBullJob(job, { attemptsMade: 0 }), { storage: mockStorage });

    await ImportedRecord.updateOne(
      { importJob: job._id, email: 'alice1@example.com' },
      { $set: { name: 'Alice Preserved' } }
    );

    // Re-seed asset & reset status to simulate redelivery before completion was finalized.
    mockStorage.seedAsset(job.cloudinaryPublicId, validBytes);
    await ImportJob.findByIdAndUpdate(job._id, { status: 'processing', completedAt: null });

    const secondResult = await processImportJob(makeFakeBullJob(job, { attemptsMade: 1 }), {
      storage: mockStorage,
    });
    assert.equal(secondResult.processedRecords, 12);
    assert.equal(await ImportedRecord.countDocuments({ importJob: job._id }), 12);

    const alice = await ImportedRecord.findOne({
      importJob: job._id,
      email: 'alice1@example.com',
    });
    assert.equal(alice.name, 'Alice Preserved');
  });

  it('handles duplicate emails within the same CSV explicitly without inflating processedRecords', async () => {
    const job = await createPendingImportJob(user._id, mockStorage, 'duplicate-emails.csv');
    const result = await processImportJob(makeFakeBullJob(job), { storage: mockStorage });

    assert.equal(result.totalRecords, 6);
    assert.equal(result.processedRecords, 4);
    assert.equal(result.failedRecords, 2);

    const records = await ImportedRecord.find({ importJob: job._id }).lean();
    assert.equal(records.length, 4);
    assert.equal(records.find((r) => r.email === 'alice@example.com').name, 'Alice First');
    assert.equal(records.find((r) => r.email === 'bob@example.com').name, 'Bob First');
  });

  it('recovers from a mid-job worker crash after batch 1, keeps Cloudinary asset until retry succeeds, preserves accurate counts, and clears prior error', async () => {
    const job = await createPendingImportJob(user._id, mockStorage, 'valid.csv');
    const publicId = job.cloudinaryPublicId;

    await assert.rejects(
      () =>
        processImportJob(makeFakeBullJob(job, { attemptsMade: 0 }), {
          storage: mockStorage,
          onAfterBatch({ batchNumber }) {
            if (batchNumber === 1) {
              throw new Error('Simulated worker crash after batch 1');
            }
          },
        }),
      /Simulated worker crash/
    );

    assert.equal(await ImportedRecord.countDocuments({ importJob: job._id }), 4);
    const afterCrashJob = await ImportJob.findById(job._id);
    assert.equal(afterCrashJob.status, 'failed');
    assert.equal(afterCrashJob.processedRecords, 4);
    assert.match(afterCrashJob.error, /Simulated worker crash/);
    assert.equal(afterCrashJob.completedAt, null);
    assert.ok(mockStorage.assets.has(publicId)); // Retained on failure!

    const retryResult = await processImportJob(makeFakeBullJob(job, { attemptsMade: 1 }), {
      storage: mockStorage,
    });
    assert.equal(retryResult.totalRecords, 12);
    assert.equal(retryResult.processedRecords, 12);
    assert.equal(retryResult.failedRecords, 0);

    const finalJob = await ImportJob.findById(job._id);
    assert.equal(finalJob.status, 'completed');
    assert.equal(finalJob.processedRecords, 12);
    assert.equal(finalJob.error, null);
    assert.ok(finalJob.completedAt);
    assert.equal(mockStorage.assets.has(publicId), false); // Deleted only after completion!
  });

  it('BullMQ retries transient errors automatically but does NOT retry permanent CSV or missing-asset errors', async () => {
    const redisUrl = process.env.TEST_REDIS_URL || process.env.REDIS_URL;
    const workerRedis = createRedisConnection(redisUrl);
    await workerRedis.connect();

    let transientAttempts = 0;
    const workerHandle = startImportWorker({
      connection: workerRedis,
      hooks: {
        storage: mockStorage,
        beforeBatchPersist({ batchNumber, attempt }) {
          if (batchNumber === 2 && attempt === 1) {
            transientAttempts++;
            throw new Error('Transient MongoNetworkError');
          }
        },
      },
    });

    try {
      const queue = getImportQueue();

      // Transient DB error -> retried and completed on attempt 2.
      const transientJob = await createPendingImportJob(user._id, mockStorage, 'valid.csv');
      const transientJobId = transientJob._id.toString();
      createdJobIds.push(transientJobId);

      await queue.add(
        'process-csv',
        { importJobId: transientJobId, userId: user._id.toString() },
        { jobId: transientJobId, attempts: 3, backoff: { type: 'fixed', delay: 100 } }
      );

      const deadline1 = Date.now() + 8000;
      let finalTransient;
      while (Date.now() < deadline1) {
        finalTransient = await ImportJob.findById(transientJobId);
        if (finalTransient.status === 'completed') break;
        await new Promise((r) => setTimeout(r, 40));
      }

      assert.equal(transientAttempts, 1);
      assert.equal(finalTransient.status, 'completed');
      assert.equal(finalTransient.processedRecords, 12);
      assert.equal(finalTransient.error, null);
      assert.equal(await ImportedRecord.countDocuments({ importJob: transientJobId }), 12);

      // Permanent CSV validation error -> fails immediately on attempt 1 (no retries).
      const permanentJob = await createPendingImportJob(
        user._id,
        mockStorage,
        'missing-columns.csv'
      );
      const permanentJobId = permanentJob._id.toString();
      createdJobIds.push(permanentJobId);

      await queue.add(
        'process-csv',
        { importJobId: permanentJobId, userId: user._id.toString() },
        { jobId: permanentJobId, attempts: 3, backoff: { type: 'fixed', delay: 100 } }
      );

      const deadline2 = Date.now() + 8000;
      let bullPermJob;
      while (Date.now() < deadline2) {
        bullPermJob = await queue.getJob(permanentJobId);
        if (bullPermJob && (await bullPermJob.getState()) === 'failed') break;
        await new Promise((r) => setTimeout(r, 40));
      }

      assert.equal(await bullPermJob.getState(), 'failed');
      assert.equal(bullPermJob.attemptsMade, 1);

      const dbPermJob = await ImportJob.findById(permanentJobId);
      assert.equal(dbPermJob.status, 'failed');
      assert.match(dbPermJob.error, /Missing required CSV column/i);
      assert.equal(dbPermJob.completedAt, null);
    } finally {
      await workerHandle.close();
      if (workerRedis.status !== 'end') {
        await workerRedis.quit().catch(() => workerRedis.disconnect());
      }
    }
  });

  it('skips already completed jobs without re-downloading the deleted Cloudinary asset', async () => {
    const job = await createPendingImportJob(user._id, mockStorage, 'valid.csv');
    const first = await processImportJob(makeFakeBullJob(job), { storage: mockStorage });
    assert.equal(first.processedRecords, 12);
    assert.equal(mockStorage.assets.has(job.cloudinaryPublicId), false);

    const second = await processImportJob(makeFakeBullJob(job, { attemptsMade: 1 }), {
      storage: mockStorage,
    });
    assert.equal(second.skipped, true);
    assert.equal(second.processedRecords, 12);
    assert.equal(await ImportedRecord.countDocuments({ importJob: job._id }), 12);
  });
});
