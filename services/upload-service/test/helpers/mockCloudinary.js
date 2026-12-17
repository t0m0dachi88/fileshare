import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { cloudinaryStorage } from '../../src/config/cloudinary.js';

/**
 * Creates an in-memory Cloudinary storage stub for automated tests without
 * making live network calls or requiring real Cloudinary credentials.
 */
export function createMockCloudinaryStorage() {
  const assets = new Map();
  const deleted = [];
  const downloads = [];

  const mock = {
    assets,
    deleted,
    downloads,

    async uploadCsvBuffer({ buffer, userId }) {
      const publicId = `csv-imports/${userId}/${Date.now()}-${crypto.randomUUID()}.csv`;
      assets.set(publicId, Buffer.from(buffer));
      return {
        publicId,
        resourceType: 'raw',
        deliveryType: 'private',
        bytes: buffer.length,
      };
    },

    async downloadCsvStream({ publicId }) {
      downloads.push(publicId);
      const buf = assets.get(publicId);
      if (!buf) {
        const err = new Error('Failed to download CSV from storage (HTTP 404).');
        err.statusCode = 404;
        err.code = 'STORAGE_NOT_FOUND';
        throw err;
      }
      return Readable.from(buf);
    },

    async deleteCsvAsset({ publicId }) {
      deleted.push(publicId);
      const existed = assets.delete(publicId);
      return { result: existed ? 'ok' : 'not found' };
    },

    async deleteCsvAssetQuietly(asset) {
      if (!asset?.publicId) return;
      deleted.push(asset.publicId);
      assets.delete(asset.publicId);
    },

    seedAsset(publicId, content) {
      const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
      assets.set(publicId, buf);
      return {
        publicId,
        resourceType: 'raw',
        deliveryType: 'private',
        bytes: buf.length,
      };
    },
  };

  return mock;
}

export function installMockCloudinaryStorage(mock) {
  const originals = { ...cloudinaryStorage };
  cloudinaryStorage.uploadCsvBuffer = mock.uploadCsvBuffer;
  cloudinaryStorage.downloadCsvStream = mock.downloadCsvStream;
  cloudinaryStorage.deleteCsvAsset = mock.deleteCsvAsset;
  cloudinaryStorage.deleteCsvAssetQuietly = mock.deleteCsvAssetQuietly;

  return function restore() {
    Object.assign(cloudinaryStorage, originals);
  };
}
