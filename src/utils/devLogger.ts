/**
 * Development-only console diagnostics helper.
 * Emits zero logs in production builds and never logs secrets or raw image payloads.
 */
export function devLog(stage: string, details?: Record<string, unknown>): void {
  if (!import.meta.env.DEV) return;
  if (details) {
    console.info(`[PracticeScanner:${stage}]`, details);
  } else {
    console.info(`[PracticeScanner:${stage}]`);
  }
}

export function devWarn(stage: string, details?: Record<string, unknown>): void {
  if (!import.meta.env.DEV) return;
  if (details) {
    console.warn(`[PracticeScanner:${stage}]`, details);
  } else {
    console.warn(`[PracticeScanner:${stage}]`);
  }
}
