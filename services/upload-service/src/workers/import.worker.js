import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { UnrecoverableError, Worker } from 'bullmq';
import { cloudinaryStorage } from '../config/cloudinary.js';
import { connectDB, disconnectDB } from '../config/db.js';
import { createRedisConnection } from '../config/redis.js';
import ImportJob from '../models/ImportJob.js';
import ImportedRecord from '../models/ImportedRecord.js';
import { IMPORT_QUEUE_NAME } from '../queues/import.queue.js';
import { CsvValidationError, processCsvStream } from '../utils/csv.js';

export const WORKER_OPTIONS = {
  concurrency: 1,
  lockDuration: 30000,
  stalledInterval: 15000,
  maxStalledCount: 2,
};

function getBatchSize() {
  const parsed = Number.parseInt(process.env.IMPORT_BATCH_SIZE, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 100;
}

function isDuplicateKeyOnlyError(err) {
  if (!err) return false;
  if (err.code === 11000 && !Array.isArray(err.writeErrors)) return true;
  if (Array.isArray(err.writeErrors) && err.writeErrors.length > 0) {
    return err.writeErrors.every((we) => we.code === 11000);
  }
  return false;
}

function isPermanentFailure(err) {
  return (
    err instanceof CsvValidationError ||
    err instanceof UnrecoverableError ||
    err?.code === 'STORAGE_NOT_FOUND'
  );
}

function sanitizeErrorMessage(err) {
  if (err?.code === 'STORAGE_NOT_FOUND') {
    return 'Uploaded CSV asset could not be found in storage.';
  }
  if (err instanceof CsvValidationError) {
    return err.message;
  }
  if (err?.message && !err.message.includes('http')) {
    return err.message;
  }
  return 'CSV import failed during background processing.';
}

/**
 * Idempotently upserts a batch of valid CSV rows keyed by `{ importJob, email }`.
 * Uses `$setOnInsert` so retries never overwrite already-persisted records or create duplicates.
 */
async function upsertRecordBatch(importJob, rows) {
  if (rows.length === 0) return { upsertedCount: 0, matchedCount: 0 };

  const now = new Date();
  const ops = rows.map((row) => ({
    updateOne: {
      filter: { importJob: importJob._id, email: row.email },
      update: {
        $setOnInsert: {
          user: importJob.user,
          importJob: importJob._id,
          name: row.name,
          email: row.email,
          createdAt: now,
        },
      },
      upsert: true,
    },
  }));

  try {
    const result = await ImportedRecord.bulkWrite(ops, { ordered: false });
    return {
      upsertedCount: result.upsertedCount || 0,
      matchedCount: result.matchedCount || 0,
    };
  } catch (err) {
    if (isDuplicateKeyOnlyError(err)) {
      return {
        upsertedCount: err.result?.upsertedCount || 0,
        matchedCount: err.result?.matchedCount || 0,
      };
    }
    throw err;
  }
}

/**
 * Processes a queued CSV import job by streaming the private CSV asset from Cloudinary,
 * upserting batches idempotently into MongoDB, and deleting the asset only on completion.
 */
export async function processImportJob(job, hooks = {}) {
  const { importJobId } = job.data;
  const attempt = (job.attemptsMade ?? 0) + 1;
  const maxAttempts = job.opts?.attempts ?? 3;
  const storage = hooks.storage || cloudinaryStorage;

  const importJob = await ImportJob.findById(importJobId);
  if (!importJob) {
    throw new UnrecoverableError(`ImportJob ${importJobId} not found.`);
  }

  // Do not reprocess jobs that already reached the terminal completed state.
  if (importJob.status === 'completed') {
    console.log('[Worker] Skipping already completed job', {
      jobId: job.id,
      importJobId: String(importJob._id),
    });
    return {
      skipped: true,
      importJobId: String(importJob._id),
      totalRecords: importJob.totalRecords,
      processedRecords: importJob.processedRecords,
      failedRecords: importJob.failedRecords,
    };
  }

  // Atomically claim the job for processing while never overwriting a completed state.
  const claimed = await ImportJob.findOneAndUpdate(
    { _id: importJob._id, status: { $ne: 'completed' } },
    {
      $set: {
        status: 'processing',
        error: null,
        completedAt: null,
      },
    },
    { returnDocument: 'after' }
  );

  if (!claimed) {
    return {
      skipped: true,
      importJobId: String(importJob._id),
    };
  }

  console.log('[Worker] Processing job', {
    jobId: job.id,
    importJobId: String(importJob._id),
    attempt: `${attempt}/${maxAttempts}`,
  });

  const assetRef = {
    publicId: importJob.cloudinaryPublicId,
    resourceType: importJob.cloudinaryResourceType || 'raw',
    deliveryType: importJob.cloudinaryDeliveryType || 'private',
  };

  const seenEmailsInCsv = new Set();
  let failedRecords = 0;
  let processedRecords = await ImportedRecord.countDocuments({
    importJob: importJob._id,
  });
  let batchNumber = 0;

  try {
    const csvStream = await storage.downloadCsvStream(assetRef);
    const batchSize = getBatchSize();

    const { totalRows } = await processCsvStream(csvStream, {
      batchSize,
      async onBatch({ validRows, batchFailed, rowsReadSoFar }) {
        batchNumber++;

        const uniqueRowsToPersist = [];
        let duplicateRowsInCsv = 0;

        for (const row of validRows) {
          if (seenEmailsInCsv.has(row.email)) {
            duplicateRowsInCsv++;
          } else {
            seenEmailsInCsv.add(row.email);
            uniqueRowsToPersist.push(row);
          }
        }

        if (hooks.beforeBatchPersist) {
          await hooks.beforeBatchPersist({
            batchNumber,
            attempt,
            rows: uniqueRowsToPersist,
          });
        }

        await upsertRecordBatch(importJob, uniqueRowsToPersist);

        // Derive processedRecords from MongoDB ground truth so retries never inflate counts.
        processedRecords = await ImportedRecord.countDocuments({
          importJob: importJob._id,
        });
        failedRecords += batchFailed + duplicateRowsInCsv;

        const runningTotal = Math.max(importJob.totalRecords || 0, rowsReadSoFar);

        await ImportJob.findOneAndUpdate(
          { _id: importJob._id, status: { $ne: 'completed' } },
          {
            $set: {
              totalRecords: runningTotal,
              processedRecords,
              failedRecords,
            },
          }
        );

        if (runningTotal > 0 && typeof job.updateProgress === 'function') {
          const pct = Math.min(
            99,
            Math.round(((processedRecords + failedRecords) / runningTotal) * 100)
          );
          await job.updateProgress(pct);
        }

        if (hooks.onAfterBatch) {
          await hooks.onAfterBatch({
            batchNumber,
            attempt,
            processedRecords,
            failedRecords,
          });
        }
      },
    });

    processedRecords = await ImportedRecord.countDocuments({
      importJob: importJob._id,
    });

    await ImportJob.findOneAndUpdate(
      { _id: importJob._id, status: { $ne: 'completed' } },
      {
        $set: {
          status: 'completed',
          totalRecords: totalRows,
          processedRecords,
          failedRecords,
          error: null,
          completedAt: new Date(),
        },
      }
    );

    if (typeof job.updateProgress === 'function') {
      await job.updateProgress(100);
    }

    // Delete Cloudinary asset only after successful completion.
    await storage.deleteCsvAssetQuietly(assetRef);

    return {
      importJobId: String(importJob._id),
      totalRecords: totalRows,
      processedRecords,
      failedRecords,
    };
  } catch (err) {
    const permanent = isPermanentFailure(err);
    const safeMessage = sanitizeErrorMessage(err);

    console.error('[Worker] Job attempt failed', {
      jobId: job.id,
      importJobId: String(importJob._id),
      attempt: `${attempt}/${maxAttempts}`,
      permanent,
      error: safeMessage,
    });

    const safeProcessed = await ImportedRecord.countDocuments({
      importJob: importJob._id,
    }).catch(() => processedRecords);

    // Keep completedAt null and retain the Cloudinary asset so retries can re-download it.
    await ImportJob.findOneAndUpdate(
      { _id: importJob._id, status: { $ne: 'completed' } },
      {
        $set: {
          status: 'failed',
          processedRecords: safeProcessed,
          failedRecords,
          error: safeMessage,
          completedAt: null,
        },
      }
    ).catch((updateErr) => {
      console.error('[Worker] Failed to persist failure state:', updateErr.message);
    });

    if (permanent && !(err instanceof UnrecoverableError)) {
      throw new UnrecoverableError(safeMessage);
    }
    throw err;
  }
}

export function startImportWorker({ connection, hooks, workerOptions = {} } = {}) {
  const redisConnection = connection || createRedisConnection();
  const ownsConnection = !connection;

  const processor = hooks
    ? (job) => processImportJob(job, hooks)
    : processImportJob;

  const worker = new Worker(IMPORT_QUEUE_NAME, processor, {
    connection: redisConnection,
    ...WORKER_OPTIONS,
    ...workerOptions,
  });

  worker.on('completed', (job, result) => {
    console.log('[Worker] Job completed:', { jobId: job.id, result });
  });

  worker.on('failed', (job, err) => {
    console.error('[Worker] Job failed event:', {
      jobId: job?.id,
      attemptsMade: job?.attemptsMade,
      error: err.message,
    });
  });

  worker.on('stalled', (jobId) => {
    console.warn('[Worker] Job stalled and queued for recovery:', { jobId });
  });

  worker.on('error', (err) => {
    console.error('[Worker] Worker error:', err.message);
  });

  return {
    worker,
    async close() {
      await worker.close();
      if (ownsConnection && redisConnection.status !== 'end') {
        await redisConnection.quit().catch(() => redisConnection.disconnect());
      }
    },
  };
}

async function runStandaloneWorker() {
  await connectDB();
  console.log('[Worker] Connected to MongoDB');

  const redisConnection = createRedisConnection();
  await redisConnection.connect();
  await redisConnection.ping();
  console.log('[Worker] Connected to Redis');

  const { worker } = startImportWorker({ connection: redisConnection });
  console.log(`[Worker] Listening on queue "${IMPORT_QUEUE_NAME}"`);

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Worker] Received ${signal}, draining active job and shutting down...`);
    try {
      // BullMQ worker.close() stops fetching new jobs and waits for the active job to finish.
      await worker.close();
      if (redisConnection.status !== 'end') {
        await redisConnection.quit().catch(() => redisConnection.disconnect());
      }
      await disconnectDB();
      console.log('[Worker] Shutdown complete');
    } finally {
      process.exit(0);
    }
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  runStandaloneWorker().catch((err) => {
    console.error('[Worker] Startup failed:', err.message);
    process.exit(1);
  });
}
