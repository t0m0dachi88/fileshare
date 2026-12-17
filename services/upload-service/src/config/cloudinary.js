import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { v2 as cloudinary } from 'cloudinary';

const DEFAULT_FOLDER = 'csv-imports';
const DEFAULT_SIGNED_URL_TTL_SECONDS = 300;

export function configureCloudinary() {
  const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
  const apiKey = process.env.CLOUDINARY_API_KEY;
  const apiSecret = process.env.CLOUDINARY_API_SECRET;

  if (!cloudName || !apiKey || !apiSecret) {
    throw new Error(
      'Cloudinary credentials (CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET) are required.'
    );
  }

  cloudinary.config({
    cloud_name: cloudName,
    api_key: apiKey,
    api_secret: apiSecret,
    secure: true,
  });

  return cloudinary;
}

/**
 * Streams an in-memory CSV buffer to Cloudinary as a private raw asset.
 */
export function uploadCsvBuffer({ buffer, userId }) {
  configureCloudinary();

  const folder = (process.env.CLOUDINARY_FOLDER || DEFAULT_FOLDER).replace(/^\/+|\/+$/g, '');
  const uniqueName = `${userId}/${Date.now()}-${crypto.randomUUID()}.csv`;

  return new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        resource_type: 'raw',
        type: 'private',
        folder,
        public_id: uniqueName,
        use_filename: false,
        overwrite: false,
      },
      (err, result) => {
        if (err) return reject(err);
        if (!result?.public_id) {
          return reject(new Error('Cloudinary upload returned an incomplete response.'));
        }
        return resolve({
          publicId: result.public_id,
          resourceType: result.resource_type || 'raw',
          deliveryType: result.type || 'private',
          bytes: result.bytes ?? buffer.length,
        });
      }
    );

    Readable.from(buffer).pipe(uploadStream);
  });
}

/**
 * Generates a short-lived signed authenticated download URL for a private raw CSV asset.
 */
export function getPrivateCsvDownloadUrl({
  publicId,
  resourceType = 'raw',
  deliveryType = 'private',
  ttlSeconds = DEFAULT_SIGNED_URL_TTL_SECONDS,
}) {
  configureCloudinary();

  return cloudinary.utils.private_download_url(publicId, '', {
    resource_type: resourceType,
    type: deliveryType,
    expires_at: Math.floor(Date.now() / 1000) + ttlSeconds,
  });
}

/**
 * Securely fetches a private CSV from Cloudinary and returns a Node.js Readable stream.
 */
export async function downloadCsvStream({
  publicId,
  resourceType = 'raw',
  deliveryType = 'private',
}) {
  const signedUrl = getPrivateCsvDownloadUrl({
    publicId,
    resourceType,
    deliveryType,
  });

  const response = await fetch(signedUrl);

  if (!response.ok) {
    const err = new Error(
      `Failed to download CSV from storage (HTTP ${response.status}).`
    );
    err.statusCode = response.status;
    if (response.status === 404) {
      err.code = 'STORAGE_NOT_FOUND';
    }
    throw err;
  }

  if (!response.body) {
    throw new Error('Storage download returned an empty response body.');
  }

  return Readable.fromWeb(response.body);
}

/**
 * Deletes a private raw asset from Cloudinary.
 */
export async function deleteCsvAsset({
  publicId,
  resourceType = 'raw',
  deliveryType = 'private',
}) {
  if (!publicId) return null;
  configureCloudinary();

  return cloudinary.uploader.destroy(publicId, {
    resource_type: resourceType,
    type: deliveryType,
    invalidate: true,
  });
}

export async function deleteCsvAssetQuietly(asset) {
  if (!asset?.publicId) return;
  try {
    await deleteCsvAsset(asset);
  } catch (err) {
    console.error('[Cloudinary] Failed to clean up asset:', {
      publicId: asset.publicId,
      error: err.message,
    });
  }
}

export const cloudinaryStorage = {
  uploadCsvBuffer,
  getPrivateCsvDownloadUrl,
  downloadCsvStream,
  deleteCsvAsset,
  deleteCsvAssetQuietly,
};
