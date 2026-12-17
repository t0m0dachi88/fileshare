import mongoose from 'mongoose';
import { cloudinaryStorage } from '../config/cloudinary.js';
import ImportJob from '../models/ImportJob.js';
import { enqueueImportJob } from '../queues/import.queue.js';

const HEADER_PROBE_BYTES = 4096;
export const DEFAULT_PAGE = 1;
export const DEFAULT_LIMIT = 10;
export const MAX_LIMIT = 50;

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function validateCsvBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw httpError(400, 'Uploaded CSV file is empty.');
  }

  const sample = buffer.subarray(0, Math.min(buffer.length, HEADER_PROBE_BYTES));

  // Reject binary files disguised with a .csv extension.
  if (sample.includes(0)) {
    throw httpError(400, 'Uploaded file does not appear to be a valid text CSV.');
  }

  const text = sample.toString('utf8').replace(/^\uFEFF/, '');
  const firstLine = text.split(/\r?\n/, 1)[0]?.trim() || '';
  if (!firstLine) {
    throw httpError(400, 'Uploaded CSV file must contain a non-empty header row.');
  }
}

export function calculateProgress(job) {
  if (job.status === 'completed') return 100;
  if (!job.totalRecords || job.totalRecords <= 0) return 0;
  const completed = (job.processedRecords || 0) + (job.failedRecords || 0);
  return Math.min(100, Math.round((completed / job.totalRecords) * 100));
}

export function formatImportJob(job) {
  return {
    jobId: job._id.toString(),
    originalFilename: job.originalFilename,
    status: job.status,
    totalRecords: job.totalRecords,
    processedRecords: job.processedRecords,
    failedRecords: job.failedRecords,
    progressPercentage: calculateProgress(job),
    error: job.error,
    createdAt: job.createdAt,
    completedAt: job.completedAt,
  };
}

export async function createImportJob({
  userId,
  file,
  storage = cloudinaryStorage,
  enqueue = enqueueImportJob,
}) {
  if (!file || !file.buffer) {
    throw httpError(400, 'CSV file is required under field "file".');
  }

  validateCsvBuffer(file.buffer);

  let uploaded;
  try {
    uploaded = await storage.uploadCsvBuffer({
      buffer: file.buffer,
      userId: String(userId),
    });
  } catch (err) {
    console.error('[Import] Cloudinary upload failed', {
      userId: String(userId),
      error: err.message,
    });
    throw httpError(502, 'Failed to upload CSV file to storage. Please try again.');
  }

  const assetRef = {
    publicId: uploaded.publicId,
    resourceType: uploaded.resourceType,
    deliveryType: uploaded.deliveryType,
  };

  let job;
  try {
    job = await ImportJob.create({
      user: userId,
      originalFilename: file.originalname,
      cloudinaryPublicId: uploaded.publicId,
      cloudinaryResourceType: uploaded.resourceType,
      cloudinaryDeliveryType: uploaded.deliveryType,
      fileSizeBytes: uploaded.bytes ?? file.buffer.length,
      status: 'pending',
    });
  } catch (err) {
    await storage.deleteCsvAssetQuietly(assetRef);
    throw err;
  }

  const jobId = job._id.toString();

  try {
    await enqueue({ importJobId: jobId, userId: String(userId) });
  } catch (err) {
    console.error('[Import] Failed to enqueue job', {
      jobId,
      userId: String(userId),
      error: err.message,
    });

    await Promise.allSettled([
      storage.deleteCsvAssetQuietly(assetRef),
      ImportJob.findByIdAndUpdate(job._id, {
        status: 'failed',
        error: 'Failed to enqueue import job.',
        completedAt: null,
      }),
    ]);

    throw httpError(503, 'Failed to queue import job. Please try again.');
  }

  return {
    jobId,
    status: job.status,
  };
}

export async function listUserImports({ userId, page = DEFAULT_PAGE, limit = DEFAULT_LIMIT }) {
  const skip = (page - 1) * limit;

  const [jobs, total] = await Promise.all([
    ImportJob.find({ user: userId }).sort({ createdAt: -1 }).skip(skip).limit(limit),
    ImportJob.countDocuments({ user: userId }),
  ]);

  return {
    jobs: jobs.map(formatImportJob),
    pagination: {
      page,
      limit,
      total,
      totalPages: total === 0 ? 0 : Math.ceil(total / limit),
    },
  };
}

export async function getUserImportById({ userId, jobId }) {
  if (!mongoose.Types.ObjectId.isValid(jobId)) {
    return null;
  }

  const job = await ImportJob.findOne({ _id: jobId, user: userId });
  if (!job) return null;

  return formatImportJob(job);
}
