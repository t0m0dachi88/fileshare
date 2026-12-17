# Background Job Processing Service (CSV Import)

A minimal, production-minded **Asynchronous CSV Import Service** built with Node.js (ES Modules) and Express, deployed on **Vercel Functions + Vercel Daemons**, with **Cloudinary** private file storage, **MongoDB Atlas** (Mongoose), and **BullMQ + Upstash Redis**.

- **Live Production API:** https://background-job-processor.vercel.app
- **Health Endpoint:** https://background-job-processor.vercel.app/health
- **Repository:** https://github.com/t0m0dachi88/background-job-processor

---

## Table of Contents

1. [Project Overview](#1-project-overview)
2. [Architecture & Request-to-Worker Flow](#2-architecture--request-to-worker-flow)
3. [Technology Stack](#3-technology-stack)
4. [Folder Structure](#4-folder-structure)
5. [Data Model & Database Indexes](#5-data-model--database-indexes)
6. [External Service Setup Guides](#6-external-service-setup-guides)
7. [Environment Variables](#7-environment-variables)
8. [Local Setup & Docker Worker Testing](#8-local-setup--docker-worker-testing)
9. [API Documentation & Postman Guide](#9-api-documentation--postman-guide)
10. [Reliability, Idempotency & Worker Crash Recovery](#10-reliability-idempotency--worker-crash-recovery)
11. [Testing](#11-testing)
12. [Deploying to Vercel (API + Daemon)](#12-deploying-to-vercel-api--daemon)
13. [Known Free-Tier & Operational Limitations](#13-known-free-tier--operational-limitations)

---

## 1. Project Overview

Parsing and persisting CSV files inside an HTTP handler blocks request threads, causes serverless timeouts, and leaves partial writes behind on failure. This service decouples **HTTP upload intake** from **background CSV processing**:

- **JWT Authentication & Isolation:** Users register and log in with bcrypt-hashed passwords and JWT Bearer tokens. Every user can only access their own import jobs and history; ownership is always derived from the verified JWT (`req.userId`), never from request bodies or query parameters.
- **Non-Blocking Uploads (`202 Accepted`):** `POST /api/imports` validates the CSV in memory, streams it to Cloudinary as a **private raw asset**, creates a `pending` `ImportJob` in MongoDB Atlas, enqueues a BullMQ job in Upstash Redis, and returns `202 Accepted` immediately.
- **Independent Background Worker:** A separate Vercel Daemon container (`src/workers/import.worker.js`) consumes jobs from BullMQ, securely streams the private CSV from Cloudinary using a short-lived signed URL, processes records in batches, and updates job progress in MongoDB Atlas.
- **Idempotency & Crash Recovery:** Reprocessing or retrying a partially completed job never duplicates persisted records, thanks to a MongoDB compound unique index `{ importJob: 1, email: 1 }` and `$setOnInsert` bulk upserts.

---

## 2. Architecture & Request-to-Worker Flow

```text
Client (Postman / curl / App)
  │
  │  1. POST /api/imports (Authorization: Bearer <JWT>, multipart CSV <= 4 MB)
  ▼
Express API — Vercel Function (src/app.js)
  ├── 2. Multer memoryStorage validates .csv extension, MIME type & 4 MB size cap
  ├── 3. Probes first 4 KB (rejects empty / binary / headerless CSVs with 400)
  ├── 4. Streams CSV buffer to Cloudinary (resource_type: "raw", type: "private")
  ├── 5. Creates ImportJob { status: "pending", cloudinaryPublicId } in MongoDB Atlas
  ├── 6. Adds BullMQ job to Upstash Redis ("csv-import" queue, jobId = ImportJob._id)
  └── 7. Returns 202 Accepted immediately with { jobId, status: "pending" }
         (If DB insert or Redis enqueue fails, the Cloudinary asset is deleted immediately.)

Separate Background Worker — Vercel Daemon (Dockerfile.worker -> src/workers/import.worker.js)
  ├── 8. Pulls queued job from BullMQ / Upstash Redis
  ├── 9. Atomically transitions ImportJob: pending/failed -> processing
  ├── 10. Generates short-lived signed Cloudinary private_download_url & opens Readable stream
  ├── 11. Streams rows in batches (csv-parse), validates required columns & per-row emails
  ├── 12. Idempotently upserts valid rows into ImportedRecord via bulkWrite ($setOnInsert)
  ├── 13. Updates ImportJob progress from MongoDB ground truth after each batch
  └── 14. Marks ImportJob completed (sets completedAt, deletes Cloudinary asset)
          OR marks failed (keeps completedAt: null, retains Cloudinary asset for retries)
```

---

## 3. Technology Stack

| Layer | Technology | Role |
| --- | --- | --- |
| Runtime | Node.js `>= 20` (ES Modules) | Application & worker runtime |
| HTTP API | Express 5 (`express`) | REST API hosted on Vercel Functions |
| Background Worker | BullMQ (`bullmq`) on Vercel Daemons | Independent Dockerized queue consumer |
| Queue Broker | Upstash Redis + `ioredis` | TLS (`rediss://`) Redis backing BullMQ |
| Database | MongoDB Atlas + Mongoose 9 (`mongoose`) | Users, `ImportJob`, and `ImportedRecord` storage |
| File Storage | Cloudinary (`cloudinary` v2 SDK) | Private `raw` CSV storage with signed downloads |
| Authentication | `bcrypt` + `jsonwebtoken` | Password hashing (10 rounds) & Bearer JWTs |
| Uploads & CSV | `multer` (memoryStorage) + `csv-parse` | In-memory upload intake & streaming CSV parsing |
| Tests | Node.js built-in `node:test` | 36 automated unit & integration tests |
| Containers | Docker & Docker Compose | Vercel Daemon image + local worker testing |

---

## 4. Folder Structure

```text
background-import-service/
├── src/
│   ├── config/
│   │   ├── cloudinary.js          # Private raw upload, signed download stream & asset delete
│   │   ├── db.js                  # Reusable MongoDB Atlas connection (serverless-safe cache)
│   │   └── redis.js               # Upstash-ready IORedis (TLS for rediss://, maxRetriesPerRequest: null)
│   ├── models/
│   │   ├── User.js                # User schema (bcrypt pre-save hook, unique email index)
│   │   ├── ImportJob.js           # Job status, counts, Cloudinary metadata, timestamps
│   │   └── ImportedRecord.js      # Imported CSV rows + { importJob: 1, email: 1 } unique index
│   ├── middleware/
│   │   └── auth.js                # JWT Bearer authentication middleware (sets req.userId)
│   ├── routes/
│   │   ├── auth.routes.js         # /api/auth/* routes
│   │   └── import.routes.js       # /api/imports/* routes + Multer memoryStorage (4 MB cap)
│   ├── controllers/
│   │   ├── auth.controller.js     # Thin auth request handlers
│   │   └── import.controller.js   # Thin import request handlers
│   ├── services/
│   │   └── import.service.js      # CSV validation, Cloudinary upload/cleanup, history & status
│   ├── queues/
│   │   └── import.queue.js        # BullMQ "csv-import" queue (3 attempts, 2s exponential backoff)
│   ├── workers/
│   │   └── import.worker.js       # Standalone BullMQ worker + graceful SIGTERM handler
│   ├── utils/
│   │   └── csv.js                 # Streaming CSV batch parser (csv-parse)
│   ├── app.js                     # Express app exported for Vercel Functions (no app.listen)
│   └── server.js                  # Local HTTP server entrypoint (guarded by !process.env.VERCEL)
├── test/
│   ├── fixtures/                  # Small CSV fixtures (valid, invalid emails, duplicates, etc.)
│   ├── helpers/
│   │   └── mockCloudinary.js      # In-memory Cloudinary stub for deterministic tests
│   ├── auth.test.js               # Registration, login, bcrypt & JWT tests (11 tests)
│   ├── cloudinary.test.js         # Cloudinary SDK, signed URLs & vercel.json checks (4 tests)
│   ├── import.test.js             # Upload, 4 MB limit, Cloudinary/queue failures & isolation (8 tests)
│   ├── reliability.test.js        # Idempotency, retries & mid-job crash recovery (6 tests)
│   └── worker.test.js             # Streaming worker & separate-process SIGTERM tests (7 tests)
├── Dockerfile.worker              # Container image built by Vercel Daemons (linux/amd64)
├── docker-compose.yml             # Local Docker testing for Dockerfile.worker + Redis (+ Mongo)
├── vercel.json                    # Vercel Express + Daemons configuration
├── postman_collection.json        # Ready-to-import Postman v2.1 test collection
├── .dockerignore
├── .env.example
├── .gitignore
├── package.json
└── README.md
```

---

## 5. Data Model & Database Indexes

### Collections

- **`User`**: `name`, `email` (lowercase, trimmed, regex-validated), `password` (min 8 chars, bcrypt-hashed, `select: false`, stripped from JSON), `createdAt`.
- **`ImportJob`**: `user` (`ObjectId -> User`), `originalFilename`, `cloudinaryPublicId`, `cloudinaryResourceType` (`"raw"`), `cloudinaryDeliveryType` (`"private"`), `fileSizeBytes`, `status` (`pending | processing | completed | failed`), `totalRecords`, `processedRecords`, `failedRecords`, `error`, `createdAt`, `completedAt`. Internal Cloudinary fields are stripped from API responses. CSV contents are never stored in MongoDB.
- **`ImportedRecord`**: `user` (`ObjectId -> User`), `importJob` (`ObjectId -> ImportJob`), `name`, `email` (lowercase, trimmed), `createdAt`.

### Indexes

| Collection | Index | Options | Purpose |
| --- | --- | --- | --- |
| `users` | `{ email: 1 }` | `unique: true` | Enforces unique emails at DB level & fast login lookup |
| `importjobs` | `{ user: 1, createdAt: -1 }` | — | Powers `GET /api/imports` sorted newest-first & ownership checks |
| `importedrecords` | `{ importJob: 1, email: 1 }` | `unique: true` | Enforces database-level idempotency per job & fast indexed `countDocuments({ importJob })` |
| `importedrecords` | `{ user: 1, importJob: 1 }` | — | Supports user-scoped and job-scoped record queries |

---

## 6. External Service Setup Guides

### A. MongoDB Atlas

1. Create a free **M0** cluster at [MongoDB Atlas](https://www.mongodb.com/atlas).
2. In **Database Access**, create a database user with `readWrite` permissions on your database.
3. In **Network Access**, add `0.0.0.0/0` so Vercel Functions and Vercel Daemons (which use dynamic egress IPs) can connect.
4. Copy the Node.js connection string (`mongodb+srv://<user>:<password>@<cluster>.mongodb.net/<dbname>?retryWrites=true&w=majority`) and set it as `MONGO_URI`.

### B. Upstash Redis

1. Create a Redis database in [Upstash](https://upstash.com/) in **`us-east-1`** (matches the `iad1` Vercel region in `vercel.json` for low latency).
2. Open the database details → **Connect** → copy the **TLS** Redis URL:
   ```text
   rediss://default:<password>@<endpoint>.upstash.io:6379
   ```
3. Set it as `REDIS_URL`. `src/config/redis.js` automatically enables TLS for `rediss://` URLs and configures `maxRetriesPerRequest: null` (required by BullMQ).

### C. Cloudinary

1. Create a free account at [Cloudinary](https://cloudinary.com/).
2. From **Programmable Media → Dashboard**, copy:
   - `Cloud Name` → `CLOUDINARY_CLOUD_NAME`
   - `API Key` → `CLOUDINARY_API_KEY`
   - `API Secret` → `CLOUDINARY_API_SECRET`
3. **Private file security:**
   - Every CSV is streamed via `cloudinary.uploader.upload_stream` with `resource_type: "raw"` and `type: "private"` so files are never publicly accessible.
   - The worker downloads files using a short-lived signed URL from `cloudinary.utils.private_download_url(publicId, '', { resource_type: 'raw', type: 'private', expires_at })` (5-minute TTL) and streams the response directly into `csv-parse`.
   - Assets are deleted with `cloudinary.uploader.destroy(publicId, { resource_type: 'raw', type: 'private', invalidate: true })` once processing completes (or immediately if DB/queue creation fails).

---

## 7. Environment Variables

Copy `.env.example` to `.env` for local runs. Never commit `.env` to Git.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `MONGO_URI` | **Yes** | — | MongoDB Atlas connection string (`MONGODB_URI` is also accepted as a fallback) |
| `REDIS_URL` | **Yes** | — | Upstash Redis `rediss://...` URL (or local `redis://127.0.0.1:6379`) |
| `JWT_SECRET` | **Yes** | — | Long random string used to sign/verify JWTs |
| `JWT_EXPIRES_IN` | No | `1d` | JWT lifetime (e.g., `1h`, `1d`, `7d`) |
| `CLOUDINARY_CLOUD_NAME` | **Yes** | — | Cloudinary cloud name |
| `CLOUDINARY_API_KEY` | **Yes** | — | Cloudinary API key |
| `CLOUDINARY_API_SECRET` | **Yes** | — | Cloudinary API secret |
| `CLOUDINARY_FOLDER` | No | `csv-imports` | Cloudinary folder prefix for uploaded CSVs |
| `MAX_FILE_SIZE_MB` | No | `4` | Upload limit in MB (4 MB stays safely under Vercel Functions' 4.5 MB body limit) |
| `IMPORT_BATCH_SIZE` | No | `100` | Number of rows persisted per MongoDB `bulkWrite` batch |
| `PORT` | No | `3000` | Local HTTP server port (managed automatically by Vercel in production) |
| `NODE_ENV` | No | `development` | Set to `production` when deployed |
| `DOCKER_REDIS_URL` | No | `redis://redis:6379` | Optional external Redis override when using `docker-compose.yml` |
| `TEST_MONGODB_URI` | No | `MONGO_URI` | Dedicated MongoDB URI for running `npm test` |
| `TEST_REDIS_URL` | No | `REDIS_URL` | Dedicated Redis URI (e.g., `/1`) for running `npm test` |

Generate a strong `JWT_SECRET` with:
```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

---

## 8. Local Setup & Docker Worker Testing

### A. Run API & Worker Locally with Node.js

```bash
# 1. Install dependencies
npm install

# 2. Configure environment variables
cp .env.example .env
# Edit .env with your MONGO_URI, REDIS_URL, JWT_SECRET, and CLOUDINARY_* credentials

# 3. Terminal 1 — Start Express API (http://localhost:3000)
npm run dev

# 4. Terminal 2 — Start Background Worker independently
npm run worker
```

### B. Test the Exact Vercel Daemon Container Locally with Docker

> **Note:** Vercel Daemons do **not** run in `vercel dev` during the public beta. Use `docker-compose.yml` (which builds `Dockerfile.worker`) to test the exact production worker container locally.

```bash
# Run Dockerfile.worker + local Redis (using your MongoDB Atlas & Cloudinary from .env)
npm run docker:worker
docker compose logs -f worker

# Or include a local MongoDB container as well (no external Atlas required):
docker compose --profile local-mongo up --build -d --wait

# Stop containers
npm run docker:down
```

---

## 9. API Documentation & Postman Guide

All protected routes require `Authorization: Bearer <token>`. Missing, invalid, or expired tokens return `401 Unauthorized`. Accessing another user's job returns `404 Not Found`. Password hashes and Cloudinary public IDs are never returned in API responses.

### Endpoint Summary

| Method & Path | Auth | Purpose | Status Codes |
| --- | --- | --- | --- |
| `GET /health` | Public | Liveness & DB/Redis status | `200` |
| `POST /api/auth/register` | Public | Register a new user | `201`, `400`, `409` |
| `POST /api/auth/login` | Public | Authenticate & receive JWT | `200`, `400`, `401` |
| `GET /api/auth/me` | Bearer JWT | Return authenticated user profile | `200`, `401` |
| `POST /api/imports` | Bearer JWT | Upload CSV (`file` field, max 4 MB) & enqueue job | `202`, `400`, `401`, `413`, `502`, `503` |
| `GET /api/imports/:jobId` | Bearer JWT | Inspect status, counts, progress & error for own job | `200`, `401`, `404` |
| `GET /api/imports` | Bearer JWT | Paginated history of own jobs (`?page=1&limit=10`, max `limit=50`) | `200`, `400`, `401` |

### Expected CSV Format

Required columns (case-insensitive, trimmed): `name` and `email`. Extra columns are ignored. Rows with missing values, wrong column counts, invalid emails, or duplicate emails within the same CSV are skipped and counted in `failedRecords` without crashing the job.

```csv
name,email
John Doe,john@example.com
Jane Smith,jane@example.com
```

### `curl` Examples

Set `BASE_URL=https://background-job-processor.vercel.app` (production) or `BASE_URL=http://localhost:3000` (local):

```bash
# 1. Health check
curl "$BASE_URL/health"

# 2. Register
curl -X POST "$BASE_URL/api/auth/register" \
  -H "Content-Type: application/json" \
  -d '{"name":"Irfan","email":"irfan@example.com","password":"StrongPassword123"}'

# 3. Login (copy the returned "token")
curl -X POST "$BASE_URL/api/auth/login" \
  -H "Content-Type: application/json" \
  -d '{"email":"irfan@example.com","password":"StrongPassword123"}'

# 4. Verify unauthenticated request is rejected (401)
curl "$BASE_URL/api/imports"

# 5. Upload CSV (returns 202 Accepted immediately with jobId)
curl -X POST "$BASE_URL/api/imports" \
  -H "Authorization: Bearer <TOKEN>" \
  -F "file=@test/fixtures/valid.csv;type=text/csv"

# 6. Poll job status
curl "$BASE_URL/api/imports/<JOB_ID>" \
  -H "Authorization: Bearer <TOKEN>"

# 7. List paginated import history
curl "$BASE_URL/api/imports?page=1&limit=10" \
  -H "Authorization: Bearer <TOKEN>"
```

**Sample `POST /api/imports` (`202 Accepted`):**
```json
{
  "success": true,
  "message": "Import job queued successfully",
  "data": {
    "jobId": "6b23f82ff5447d8596b1d618",
    "status": "pending"
  }
}
```

**Sample `GET /api/imports/:jobId` (`200 OK`):**
```json
{
  "success": true,
  "data": {
    "jobId": "6b23f82ff5447d8596b1d618",
    "originalFilename": "valid.csv",
    "status": "completed",
    "totalRecords": 12,
    "processedRecords": 12,
    "failedRecords": 0,
    "progressPercentage": 100,
    "error": null,
    "createdAt": "2026-12-17T14:56:47.961Z",
    "completedAt": "2026-12-17T14:56:51.927Z"
  }
}
```

### Postman Collection

Import `postman_collection.json` directly into Postman:
1. Open Postman → **Import** → select `postman_collection.json`.
2. In the collection **Variables** tab, set `baseUrl` to either `https://background-job-processor.vercel.app` or `http://localhost:3000`.
3. Run requests **1 → 8** in order (`Login` automatically saves `{{token}}`, and `Upload CSV` automatically saves `{{jobId}}`; on request 6, attach `test/fixtures/valid.csv` to the `file` form-data field).

---

## 10. Reliability, Idempotency & Worker Crash Recovery

Background jobs run under **at-least-once delivery**, not exactly-once execution: a job or batch may execute more than once after a crash, rollout, or transient network error. Correctness is guaranteed at the database layer.

### Idempotency

- **Database uniqueness:** `ImportedRecord` enforces `{ importJob: 1, email: 1 }` (`unique: true`). The same email cannot be stored twice inside one import job, while the same email can still appear across different import jobs.
- **Non-destructive upserts (`$setOnInsert`):** Each batch executes `ImportedRecord.bulkWrite()` with `updateOne`, `upsert: true`, and `$setOnInsert`. Re-running an already-processed batch matches existing documents without duplicating or overwriting them; concurrent `E11000` races are handled gracefully.
- **Duplicate emails inside the same CSV:** Repeated emails within one CSV pass are explicitly tracked, skipped (preserving the first-seen record), and counted in `failedRecords` rather than inflating `processedRecords`.
- **Completed-job guard:** Already `completed` jobs return early without re-downloading the deleted Cloudinary asset, and all worker status writes filter on `status: { $ne: 'completed' }` so a stale attempt cannot overwrite a finished job.

### Retry & Failure Behavior

- **Queue retry policy (`src/queues/import.queue.js`):** Up to **3 attempts** with **exponential backoff** starting at `2000 ms` (`2s`, `4s`). Completed BullMQ jobs are pruned (`count: 1000`, `age: 86400s`); failed jobs are retained (`removeOnFail: false`) for inspection.
- **Stalled-job detection (`src/workers/import.worker.js`):** Built-in BullMQ lock & stall monitoring (`lockDuration: 30000 ms`, `stalledInterval: 15000 ms`, `maxStalledCount: 2`).
- **Retryable vs. permanent errors:**
  - *Retryable:* Transient MongoDB Atlas/network errors, temporary Cloudinary 5xx errors, or worker crashes are retried automatically.
  - *Permanent:* Missing required CSV columns (`CsvValidationError`), missing `ImportJob` documents, or missing Cloudinary assets (`404` / `STORAGE_NOT_FOUND`) throw BullMQ's `UnrecoverableError` to fail immediately on attempt 1 without wasting retries.

### Worker Crash Scenario (10,000-Row Example)

Suppose a user uploads a **10,000-row** CSV (`IMPORT_BATCH_SIZE=100`):

1. The API uploads the CSV to Cloudinary (private raw), creates `ImportJob` (`status: "pending"`), queues the BullMQ job in Upstash Redis, and returns `202 Accepted`.
2. The Vercel Daemon worker picks up the job (`status: "processing"`) and processes batches 1–30, persisting the first **3,000 records** to MongoDB Atlas.
3. **The worker crashes unexpectedly** (OOM, `SIGKILL`, or host restart). Because the Cloudinary asset is deleted *only after* `status: "completed"`, the CSV remains safely stored in Cloudinary.
4. The dead worker stops renewing its BullMQ lock (`lockDuration: 30s`). BullMQ's stall detector (`stalledInterval: 15s`) detects the stalled job and returns it to the queue for retry.
5. A healthy worker picks up the retry, transitions `ImportJob` back to `processing`, clears any prior `error`, and streams the CSV from Cloudinary:
   - Batches 1–30 (first 3,000 rows) execute `bulkWrite` with `upsert: true` + `$setOnInsert`. MongoDB recognizes all 3,000 `{ importJob, email }` records as already persisted—**zero duplicates created**.
   - Batches 31–100 (remaining 7,000 rows) are inserted normally.
6. After batch 100 succeeds, the worker updates `ImportJob` to `completed`, sets `completedAt`, clears `error: null`, and deletes the Cloudinary asset. If all attempts fail instead, the job remains `failed` (`completedAt: null`) with a sanitized error message visible at `GET /api/imports/:jobId`.

### Graceful `SIGTERM` Shutdown (Vercel Daemons)

During production rollouts, scale-downs, or restarts, Vercel sends `SIGTERM` and waits `terminationGracePeriodSeconds` (**60s** in `vercel.json`):
1. The worker catches `SIGTERM` and calls `await worker.close()`, which stops fetching new jobs while allowing the currently active job to finish.
2. Redis and MongoDB connections are closed cleanly before exiting with code `0`.
3. If an unusually long job exceeds the 60s grace window and is terminated, BullMQ recovers it and database-level idempotency prevents duplicates.

### Progress Tracking

- After every batch (and on failure/completion), `processedRecords` is set directly from MongoDB's ground truth via `ImportedRecord.countDocuments({ importJob })` (indexed by `{ importJob: 1, email: 1 }`), ensuring retries never inflate counts.
- `failedRecords` (invalid rows + in-CSV duplicates) is calculated cleanly for the active pass.
- `completedAt` is set exclusively upon reaching `completed`.

---

## 11. Testing

All 36 automated tests run sequentially (`--test-concurrency=1`) using Node's built-in test runner against MongoDB, Redis, and an in-memory Cloudinary stub (`test/helpers/mockCloudinary.js`):

```bash
# Example with local Docker MongoDB & Redis (use Redis DB /1 to stay isolated from any live worker on /0)
docker compose --profile local-mongo up -d --wait mongo redis

TEST_MONGODB_URI=mongodb://127.0.0.1:27017/bg_import_test \
TEST_REDIS_URL=redis://127.0.0.1:6379/1 \
JWT_SECRET=test-secret \
npm test
```

### Test Suites Included

| File | Tests | Coverage |
| --- | ---: | --- |
| `test/auth.test.js` | 11 | Registration, duplicate email (`409`), validation (`400`), bcrypt hashing in MongoDB, login (`200`/`401`), missing/invalid/expired/valid JWT (`401`/`200`), password non-exposure |
| `test/cloudinary.test.js` | 4 | Missing credentials error, signed private raw download URL format, streaming download + `404` (`STORAGE_NOT_FOUND`), Vercel Express export & `vercel.json` / `Dockerfile.worker` validation |
| `test/import.test.js` | 8 | Cloudinary private raw upload, `202` immediate response, `401` unauthenticated, `400` missing/non-CSV/binary/empty files, `413` > 4 MB, `502` Cloudinary failure, `503` queue failure + Cloudinary asset cleanup, pagination & cross-user `404` |
| `test/worker.test.js` | 7 | Multi-batch streaming processing + post-completion Cloudinary deletion, invalid emails, missing columns (retaining asset), empty CSVs, malformed rows, responsive API during processing, separate API & worker OS processes + `SIGTERM` shutdown |
| `test/reliability.test.js` | 6 | `{ importJob: 1, email: 1 }` unique index, cross-job duplicate emails allowed, reprocessing without duplicates/overwrites, in-CSV duplicate handling, mid-job crash & retry recovery with accurate counts and cleared error, live BullMQ transient retry vs. permanent failure, skipping completed jobs |

---

## 12. Deploying to Vercel (API + Daemon)

Both the Express API (Vercel Function) and the BullMQ Worker (Vercel Daemon) deploy together from this single repository via `vercel.json`:

```json
{
  "$schema": "https://openapi.vercel.sh/vercel.json",
  "framework": "express",
  "daemons": {
    "csv-import-worker": {
      "root": ".",
      "entrypoint": "Dockerfile.worker",
      "instances": { "iad1": 1 },
      "resources": { "requests": { "memory": "1Gi" } },
      "terminationGracePeriodSeconds": 60
    }
  }
}
```

### Deployment Steps

> **Important:** During the Vercel Daemons Public Beta, projects whose Vercel Root Directory is a subfolder (monorepo subdirectory) cannot run Daemons. Keep this project at the root of its own Git repository.

1. Push the repository to GitHub (confirm `.env` is ignored).
2. Import the repository at [vercel.com/new](https://vercel.com/new) (or run `vercel link` via the Vercel CLI).
3. Add all required **Production** environment variables in **Project Settings → Environment Variables** (`MONGO_URI`, `REDIS_URL`, `JWT_SECRET`, `JWT_EXPIRES_IN`, `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`, `CLOUDINARY_FOLDER`, `MAX_FILE_SIZE_MB=4`, `IMPORT_BATCH_SIZE=100`).
4. Deploy to **Production** (`vercel --prod` or push to `main`). Daemons start only on Production (and custom) deployments—not on Preview deployments.
5. Verify the live deployment:
   - `GET https://background-job-processor.vercel.app/health` returns `200` (`mongodb: "connected"`).
   - Register, login, upload `test/fixtures/valid.csv` (`202`), confirm `GET /api/imports/:jobId` reaches `completed` (`processedRecords: 12`, `progressPercentage: 100`), and verify another user receives `404`.

### Managing the Vercel Daemon

```bash
vercel daemons ls                             # List daemons and instance counts
vercel daemons inspect csv-import-worker      # Inspect daemon status
vercel daemons scale csv-import-worker iad1=0 # Pause daemon to conserve Hobby quota
vercel daemons scale csv-import-worker --reset # Restore vercel.json count (iad1=1)
```

---

## 13. Known Free-Tier & Operational Limitations

- **Vercel Daemons Hobby Plan Quotas (Important):**
  - **Provisioned Memory:** **420 GB-hours/month** on Hobby. Provisioned Memory counts every hour an instance runs, even while idle waiting for jobs. A `1Gi` daemon running continuously 24/7 consumes ~720 GB-hours/month, so **the daemon will automatically stop when the monthly Hobby quota is exhausted** until the first of the next month (UTC) or an upgrade to Pro. Scale the daemon to `0` (`vercel daemons scale csv-import-worker iad1=0` or in the Vercel Dashboard) when not actively testing.
  - **Active CPU:** **5 Active CPU-hours/month** on Hobby (counts only active CPU execution, not idle waiting).
  - **Beta constraints:** Daemons run in Production only (not Preview deployments or `vercel dev`), have no persistent local disk, do not receive inbound HTTP traffic, and require the project to be at the repository root.
- **Vercel Functions Request Body Limit:** Vercel enforces a **4.5 MB** default request body limit on Functions; this service enforces a **4 MB** CSV limit (`MAX_FILE_SIZE_MB=4`) so multipart uploads fit comfortably without paid overrides.
- **Upstash Redis Free Tier:** BullMQ workers periodically poll Redis for stalled jobs and new work, consuming commands even when idle—monitor Upstash command usage on free tiers.
- **Failed Job Assets:** Cloudinary assets for permanently failed jobs are intentionally retained for debugging/retry inspection; add a periodic Cloudinary cleanup policy if you expect high failure volume.
