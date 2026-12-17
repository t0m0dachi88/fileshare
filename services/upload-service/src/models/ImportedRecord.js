import mongoose from 'mongoose';
import { EMAIL_REGEX } from './User.js';

const importedRecordSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'User reference is required.'],
    },
    importJob: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'ImportJob',
      required: [true, 'ImportJob reference is required.'],
    },
    name: {
      type: String,
      required: [true, 'Name is required.'],
      trim: true,
    },
    email: {
      type: String,
      required: [true, 'Email is required.'],
      lowercase: true,
      trim: true,
      match: [EMAIL_REGEX, 'Please provide a valid email address.'],
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
  }
);

// Enforces database-level idempotency: each email can appear at most once per import job,
// while allowing the same email across separate import jobs.
importedRecordSchema.index({ importJob: 1, email: 1 }, { unique: true });

// Supports user-scoped and import-job-scoped record lookups.
importedRecordSchema.index({ user: 1, importJob: 1 });

const ImportedRecord = mongoose.model('ImportedRecord', importedRecordSchema);

export default ImportedRecord;
