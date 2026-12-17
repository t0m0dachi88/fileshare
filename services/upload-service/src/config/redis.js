import Redis from 'ioredis';

let sharedClient = null;

// BullMQ requires maxRetriesPerRequest: null for blocking Redis commands.
export function createRedisConnection(url = process.env.REDIS_URL) {
  if (!url) {
    throw new Error('REDIS_URL environment variable is required.');
  }

  const options = {
    maxRetriesPerRequest: null,
    lazyConnect: true,
  };

  if (url.startsWith('rediss://')) {
    options.tls = {};
  }

  const client = new Redis(url, options);

  client.on('error', (err) => {
    console.error('[Redis] Connection error:', err.message);
  });

  return client;
}

export function getRedisClient() {
  if (!sharedClient) {
    sharedClient = createRedisConnection();
  }
  return sharedClient;
}

export async function connectRedis(url = process.env.REDIS_URL) {
  if (!sharedClient) {
    sharedClient = createRedisConnection(url);
  }
  if (sharedClient.status === 'wait') {
    await sharedClient.connect();
  }
  await sharedClient.ping();
  return sharedClient;
}

export async function disconnectRedis() {
  if (!sharedClient) return;

  const client = sharedClient;
  sharedClient = null;

  if (client.status !== 'end') {
    await client.quit().catch(() => client.disconnect());
  }
}

export function getRedisStatus() {
  return sharedClient ? sharedClient.status : 'disconnected';
}
