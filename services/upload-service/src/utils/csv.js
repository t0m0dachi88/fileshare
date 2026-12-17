import { parse } from 'csv-parse';
import { EMAIL_REGEX } from '../models/User.js';

const REQUIRED_COLUMNS = ['name', 'email'];
const DEFAULT_BATCH_SIZE = 100;

export class CsvValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CsvValidationError';
  }
}

/**
 * Streams a CSV Readable stream, validates required columns and each row, and invokes `onBatch`
 * for every chunk of up to `batchSize` rows without loading the entire CSV into memory.
 */
export async function processCsvStream(
  readableStream,
  { batchSize = DEFAULT_BATCH_SIZE, onBatch }
) {
  const parser = parse({
    bom: true,
    skip_empty_lines: true,
    relax_column_count: true,
    relax_quotes: true,
  });

  readableStream.on('error', (err) => parser.destroy(err));
  const stream = readableStream.pipe(parser);

  let headerLength = 0;
  let nameIdx = -1;
  let emailIdx = -1;
  let sawHeader = false;

  let totalRows = 0;
  let batchTotal = 0;
  let batchFailed = 0;
  let validRows = [];

  for await (const row of stream) {
    if (!sawHeader) {
      sawHeader = true;
      const headers = row.map((col) => String(col ?? '').trim().toLowerCase());
      headerLength = headers.length;
      nameIdx = headers.indexOf('name');
      emailIdx = headers.indexOf('email');

      const missing = REQUIRED_COLUMNS.filter((col) => !headers.includes(col));
      if (missing.length > 0) {
        throw new CsvValidationError(
          `Missing required CSV column(s): ${missing.join(', ')}.`
        );
      }
      continue;
    }

    totalRows++;
    batchTotal++;

    if (row.length !== headerLength) {
      batchFailed++;
    } else {
      const name = String(row[nameIdx] ?? '').trim();
      const email = String(row[emailIdx] ?? '').trim().toLowerCase();

      if (!name || !email || !EMAIL_REGEX.test(email)) {
        batchFailed++;
      } else {
        validRows.push({ name, email });
      }
    }

    if (batchTotal >= batchSize) {
      await onBatch({ validRows, batchTotal, batchFailed, rowsReadSoFar: totalRows });
      validRows = [];
      batchTotal = 0;
      batchFailed = 0;
    }
  }

  if (!sawHeader) {
    throw new CsvValidationError('CSV file has no header row.');
  }

  if (batchTotal > 0) {
    await onBatch({ validRows, batchTotal, batchFailed, rowsReadSoFar: totalRows });
  }

  return { totalRows };
}
