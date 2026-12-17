import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import app from '../src/app.js';
import {
  configureCloudinary,
  downloadCsvStream,
  getPrivateCsvDownloadUrl,
} from '../src/config/cloudinary.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

describe('Cloudinary SDK & Vercel Deployment Configuration', () => {
  it('throws a clear error when Cloudinary credentials are missing', () => {
    const prev = {
      cloud: process.env.CLOUDINARY_CLOUD_NAME,
      key: process.env.CLOUDINARY_API_KEY,
      secret: process.env.CLOUDINARY_API_SECRET,
    };

    try {
      delete process.env.CLOUDINARY_CLOUD_NAME;
      delete process.env.CLOUDINARY_API_KEY;
      delete process.env.CLOUDINARY_API_SECRET;
      assert.throws(() => configureCloudinary(), /CLOUDINARY_CLOUD_NAME/);
    } finally {
      if (prev.cloud !== undefined) process.env.CLOUDINARY_CLOUD_NAME = prev.cloud;
      if (prev.key !== undefined) process.env.CLOUDINARY_API_KEY = prev.key;
      if (prev.secret !== undefined) process.env.CLOUDINARY_API_SECRET = prev.secret;
    }
  });

  it('generates a signed, time-limited private raw download URL via Cloudinary SDK', () => {
    const prev = {
      cloud: process.env.CLOUDINARY_CLOUD_NAME,
      key: process.env.CLOUDINARY_API_KEY,
      secret: process.env.CLOUDINARY_API_SECRET,
    };

    try {
      process.env.CLOUDINARY_CLOUD_NAME = 'demo-cloud';
      process.env.CLOUDINARY_API_KEY = '123456789';
      process.env.CLOUDINARY_API_SECRET = 'super-secret-signing-key';

      const url = getPrivateCsvDownloadUrl({
        publicId: 'csv-imports/user1/sample.csv',
        resourceType: 'raw',
        deliveryType: 'private',
        ttlSeconds: 120,
      });

      assert.ok(url.startsWith('https://api.cloudinary.com/v1_1/demo-cloud/raw/download'));
      assert.match(url, /type=private/);
      assert.match(url, /signature=/);
      assert.match(url, /expires_at=/);
      assert.match(url, /api_key=123456789/);
    } finally {
      if (prev.cloud !== undefined) process.env.CLOUDINARY_CLOUD_NAME = prev.cloud;
      else delete process.env.CLOUDINARY_CLOUD_NAME;
      if (prev.key !== undefined) process.env.CLOUDINARY_API_KEY = prev.key;
      else delete process.env.CLOUDINARY_API_KEY;
      if (prev.secret !== undefined) process.env.CLOUDINARY_API_SECRET = prev.secret;
      else delete process.env.CLOUDINARY_API_SECRET;
    }
  });

  it('downloadCsvStream returns a Node Readable stream on 200 and STORAGE_NOT_FOUND on 404', async () => {
    const prevFetch = globalThis.fetch;
    const prev = {
      cloud: process.env.CLOUDINARY_CLOUD_NAME,
      key: process.env.CLOUDINARY_API_KEY,
      secret: process.env.CLOUDINARY_API_SECRET,
    };

    try {
      process.env.CLOUDINARY_CLOUD_NAME = 'demo-cloud';
      process.env.CLOUDINARY_API_KEY = '123456789';
      process.env.CLOUDINARY_API_SECRET = 'super-secret-signing-key';

      globalThis.fetch = async (signedUrl) => {
        assert.match(signedUrl, /api\.cloudinary\.com/);
        return new Response('name,email\nAlice,alice@example.com\n', { status: 200 });
      };

      const stream = await downloadCsvStream({ publicId: 'csv-imports/u1/test.csv' });
      const chunks = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.from(chunk));
      }
      assert.equal(
        Buffer.concat(chunks).toString('utf8'),
        'name,email\nAlice,alice@example.com\n'
      );

      globalThis.fetch = async () => new Response('Not found', { status: 404 });
      await assert.rejects(
        () => downloadCsvStream({ publicId: 'csv-imports/u1/missing.csv' }),
        (err) => err.code === 'STORAGE_NOT_FOUND' && err.statusCode === 404
      );
    } finally {
      globalThis.fetch = prevFetch;
      if (prev.cloud !== undefined) process.env.CLOUDINARY_CLOUD_NAME = prev.cloud;
      else delete process.env.CLOUDINARY_CLOUD_NAME;
      if (prev.key !== undefined) process.env.CLOUDINARY_API_KEY = prev.key;
      else delete process.env.CLOUDINARY_API_KEY;
      if (prev.secret !== undefined) process.env.CLOUDINARY_API_SECRET = prev.secret;
      else delete process.env.CLOUDINARY_API_SECRET;
    }
  });

  it('exports Express app cleanly for Vercel Functions and defines valid vercel.json + Dockerfile.worker', async () => {
    assert.equal(typeof app, 'function');

    const vercelRaw = await fs.readFile(path.join(PROJECT_ROOT, 'vercel.json'), 'utf8');
    const vercelConfig = JSON.parse(vercelRaw);

    assert.equal(vercelConfig.framework, 'express');
    assert.ok(vercelConfig.daemons);
    const workerDaemon = vercelConfig.daemons['csv-import-worker'];
    assert.ok(workerDaemon);
    assert.equal(workerDaemon.root, '.');
    assert.equal(workerDaemon.entrypoint, 'Dockerfile.worker');
    assert.equal(workerDaemon.instances.iad1, 1);
    assert.equal(workerDaemon.resources.requests.memory, '1Gi');
    assert.equal(workerDaemon.terminationGracePeriodSeconds, 60);

    await fs.access(path.join(PROJECT_ROOT, workerDaemon.entrypoint));
  });
});
