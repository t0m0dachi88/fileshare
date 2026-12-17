import mongoose from 'mongoose';

const READY_STATES = {
  0: 'disconnected',
  1: 'connected',
  2: 'connecting',
  3: 'disconnecting',
};

let connectPromise = null;
let errorListenerAttached = false;

export function getMongoUri() {
  return process.env.MONGO_URI || process.env.MONGODB_URI;
}

/**
 * Connects to MongoDB Atlas / MongoDB and caches the active connection promise
 * so warm Vercel Function invocations safely reuse a single Mongoose connection.
 */
export async function connectDB(uri = getMongoUri()) {
  if (!uri) {
    throw new Error('MONGO_URI environment variable is required.');
  }

  if (mongoose.connection.readyState === 1) {
    return mongoose.connection;
  }

  if (!errorListenerAttached) {
    mongoose.connection.on('error', (err) => {
      console.error('[MongoDB] Connection error:', err.message);
    });
    errorListenerAttached = true;
  }

  if (!connectPromise) {
    connectPromise = mongoose
      .connect(uri, {
        serverSelectionTimeoutMS: 5000,
        maxPoolSize: 10,
      })
      .then(() => mongoose.connection)
      .catch((err) => {
        connectPromise = null;
        throw err;
      });
  }

  return connectPromise;
}

export async function disconnectDB() {
  connectPromise = null;
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
}

export function getMongoStatus() {
  return READY_STATES[mongoose.connection.readyState] || 'unknown';
}
