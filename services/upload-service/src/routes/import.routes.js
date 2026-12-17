import path from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import { authenticate } from '../middleware/auth.js';
import {
  getImportStatus,
  listImports,
  uploadImport,
} from '../controllers/import.controller.js';

const ALLOWED_CSV_MIME_TYPES = new Set([
  'text/csv',
  'application/csv',
  'application/vnd.ms-excel',
  'text/plain',
]);

// Safe 4 MB default stays below Vercel Functions' 4.5 MB request body limit
// while leaving headroom for multipart form headers.
const DEFAULT_MAX_FILE_SIZE_MB = 4;

function getMaxFileSizeBytes() {
  const mb = Number(process.env.MAX_FILE_SIZE_MB);
  const effectiveMb = Number.isFinite(mb) && mb > 0 ? mb : DEFAULT_MAX_FILE_SIZE_MB;
  return Math.floor(effectiveMb * 1024 * 1024);
}

const memoryStorage = multer.memoryStorage();

function csvFileFilter(_req, file, cb) {
  const ext = path.extname(file.originalname || '').toLowerCase();
  const mime = (file.mimetype || '').toLowerCase();

  if (ext !== '.csv' || !ALLOWED_CSV_MIME_TYPES.has(mime)) {
    const err = new Error('Only valid .csv files are allowed.');
    err.statusCode = 400;
    return cb(err);
  }

  return cb(null, true);
}

function handleCsvUpload(req, res, next) {
  const upload = multer({
    storage: memoryStorage,
    fileFilter: csvFileFilter,
    limits: {
      files: 1,
      fileSize: getMaxFileSizeBytes(),
    },
  }).single('file');

  upload(req, res, (err) => {
    if (!err) return next();

    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          error: 'Uploaded file exceeds the maximum allowed size.',
        });
      }
      if (err.code === 'LIMIT_UNEXPECTED_FILE') {
        return res.status(400).json({
          error: 'Unexpected file field. Upload a single CSV using field "file".',
        });
      }
      return res.status(400).json({ error: err.message });
    }

    return next(err);
  });
}

const router = Router();

router.use(authenticate);
router.post('/', handleCsvUpload, uploadImport);
router.get('/', listImports);
router.get('/:jobId', getImportStatus);

export default router;
