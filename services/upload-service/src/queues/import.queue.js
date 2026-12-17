import { Queue } from 'bullmq';
import { getRedisClient } from '../config/redis.js';

export const IMPORT_QUEUE_NAME = 'csv-import';

export const DEFAULT_JOB_OPTIONS = {
  attempts: 3,
  backoff: {
    type: 'exponential',
    delay: 2000,
  },
  removeOnComplete: {
    count: 1000,
    age: 24 * 3600,
  },
  removeOnFail: false,
};

let queueInstance = null;

export function getImportQueue() {
  if (!queueInstance) {
    queueInstance = new Queue(IMPORT_QUEUE_NAME, {
      connection: getRedisClient(),
      defaultJobOptions: DEFAULT_JOB_OPTIONS,
    });
  }
  return queueInstance;
}

export async function enqueueImportJob({ importJobId, userId }) {
  const queue = getImportQueue();
  const jobId = String(importJobId);

  return queue.add(
    'process-csv',
    {
      importJobId: jobId,
      userId: String(userId),
    },
    {
      jobId,
    }
  );
}

export async function closeImportQueue() {
  if (!queueInstance) return;
  const instance = queueInstance;
  queueInstance = null;
  await instance.close();
}
