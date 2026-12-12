# Continuous AI Practice Scanner

Minimalist, mobile-first continuous live camera practice scanner with local Tesseract.js OCR, structured MCQ recognition, IndexedDB persistence, and server-side Gemini (`gemini-3.5-flash-lite`) explanations.

## Architecture

- **Live Camera & Local Vision Pipeline (`src/components/ContinuousScanner.tsx`, `src/services/vision/localVisionPipeline.ts`)**:
  - Uses `navigator.mediaDevices.getUserMedia()` with rear-camera preference on mobile.
  - Keeps video 100% local in the browser—video streams are never sent to the AI backend.
  - Samples frames on a configurable interval, resizes & enhances frames on an offscreen canvas, and runs a persistent `tesseract.js` OCR worker.
- **MCQ Recognition & Cost Optimization (`src/utils/mcqParser.ts`)**:
  - Extracts question stems and `A`/`B`/`C`/`D` answer choices without fabricating missing options.
  - Rejects arbitrary non-question text before making any API requests.
  - Normalizes extracted text, computes stable `fp_*` fingerprints, detects flicker vs. material content changes, enforces session request caps and cooldown throttling, and caches previous results in IndexedDB.
- **Server-Side Gemini API (`server/app.ts`, `server/geminiService.ts`)**:
  - `POST /api/practice/analyze` accepts `{ question, options }` and returns `{ question, correctOption, answer, explanation, confidence }`.
  - Validates JSON responses, enforces timeouts, rate limits requests, and keeps `GEMINI_API_KEY` strictly server-side.
- **IndexedDB Persistence (`src/services/storage/indexedDbAdapter.ts`)**:
  - Automatically stores completed practice analyses (`question`, `options`, `correctOption`, `answer`, `explanation`, `confidence`, `processingDurationMs`, `timestamp`) locally in IndexedDB with search and deletion.

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```

2. Configure environment variables (`.env` from `.env.example`):
   ```env
   GEMINI_API_KEY=your_gemini_api_key_here
   PORT=3000
   ```

3. Run in development:
   ```bash
   npm run dev
   ```

4. Run unit tests, type checks, and production build:
   ```bash
   npx --yes tsx --test src/utils/mcqParser.test.ts
   npm run lint
   npm run build
   ```

## Vercel Deployment

`vercel.json` and `/api/*.ts` serverless endpoints (`api/health.ts`, `api/practice/analyze.ts`, `api/[...slug].ts`) are configured for Vercel deployment:

1. Push the repository to GitHub/GitLab/Bitbucket and import it into Vercel (Vite preset, build command `npm run build`, output directory `dist`).
2. Add `GEMINI_API_KEY` in **Project Settings → Environment Variables**.
3. Deploy. Vercel serves the Vite frontend from `dist/` over HTTPS and routes `/api/health` and `/api/practice/analyze` to Node.js serverless functions.
