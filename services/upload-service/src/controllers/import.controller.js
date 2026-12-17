import {
  createImportJob,
  DEFAULT_LIMIT,
  DEFAULT_PAGE,
  getUserImportById,
  listUserImports,
  MAX_LIMIT,
} from '../services/import.service.js';

const POSITIVE_INT_RE = /^[1-9][0-9]*$/;

function parsePositiveInt(raw, fallback, field, max = Number.MAX_SAFE_INTEGER) {
  if (raw === undefined) return { ok: true, value: fallback };
  if (typeof raw !== 'string' || !POSITIVE_INT_RE.test(raw)) {
    return { ok: false, error: `Query parameter "${field}" must be a positive integer.` };
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    return {
      ok: false,
      error: `Query parameter "${field}" must be between 1 and ${max}.`,
    };
  }
  return { ok: true, value };
}

export async function uploadImport(req, res) {
  if (!req.file) {
    return res.status(400).json({ error: 'CSV file is required under field "file".' });
  }

  const data = await createImportJob({
    userId: req.userId,
    file: req.file,
  });

  return res.status(202).json({
    success: true,
    message: 'Import job queued successfully',
    data,
  });
}

export async function listImports(req, res) {
  const pageResult = parsePositiveInt(req.query.page, DEFAULT_PAGE, 'page');
  if (!pageResult.ok) {
    return res.status(400).json({ error: pageResult.error });
  }

  const limitResult = parsePositiveInt(req.query.limit, DEFAULT_LIMIT, 'limit', MAX_LIMIT);
  if (!limitResult.ok) {
    return res.status(400).json({ error: limitResult.error });
  }

  const data = await listUserImports({
    userId: req.userId,
    page: pageResult.value,
    limit: limitResult.value,
  });

  return res.status(200).json({
    success: true,
    data,
  });
}

export async function getImportStatus(req, res) {
  const job = await getUserImportById({
    userId: req.userId,
    jobId: req.params.jobId,
  });

  if (!job) {
    return res.status(404).json({ error: 'Import job not found.' });
  }

  return res.status(200).json({
    success: true,
    data: job,
  });
}
