import mongoose from 'mongoose';

export const IMPORT_JOB_STATUSES = ['pending', 'processing', 'completed', 'failed'];

const importJobSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'User reference is required.'],
    },
    originalFilename: {
      type: String,
      required: [true, 'Original filename is required.'],
      trim: true,
      maxlength: [255, 'Filename must be at most 255 characters.'],
    },
    cloudinaryPublicId: {
      type: String,
      required: [true, 'Cloudinary public ID is required.'],
    },
    cloudinaryResourceType: {
      type: String,
      default: 'raw',
      required: true,
    },
    cloudinaryDeliveryType: {
      type: String,
      default: 'private',
      required: true,
    },
    fileSizeBytes: {
      type: Number,
      default: 0,
      min: 0,
    },
    status: {
      type: String,
      enum: IMPORT_JOB_STATUSES,
      default: 'pending',
      required: true,
    },
    totalRecords: {
      type: Number,
      default: 0,
      min: 0,
    },
    processedRecords: {
      type: Number,
      default: 0,
      min: 0,
    },
    failedRecords: {
      type: Number,
      default: 0,
      min: 0,
    },
    error: {
      type: String,
      default: null,
    },
    completedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    toJSON: {
      transform(_doc, ret) {
        ret.jobId = ret._id.toString();
        delete ret._id;
        delete ret.__v;
        delete ret.cloudinaryPublicId;
        delete ret.cloudinaryResourceType;
        delete ret.cloudinaryDeliveryType;
        return ret;
      },
    },
  }
);

// Serves GET /api/imports (user history sorted newest-first) and user-scoped ownership lookups.
importJobSchema.index({ user: 1, createdAt: -1 });

const ImportJob = mongoose.model('ImportJob', importJobSchema);

export default ImportJob;
