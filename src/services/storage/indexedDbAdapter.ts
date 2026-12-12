import type {
  PracticeResultRecord,
  ScannerSettings,
  UsageStats,
} from '../../types/study';
import { clampScanRegion, DEFAULT_SCAN_REGION } from '../vision/scanGeometry';

const DB_NAME = 'continuous_practice_scanner_db';
const DB_VERSION = 1;
const STORE_HISTORY = 'history';
const STORE_CACHE = 'cache';
const STORE_META = 'meta';

export const DEFAULT_SCANNER_SETTINGS: ScannerSettings = {
  samplingIntervalMs: 140,
  minOcrConfidence: 0.58,
  maxRequestsPerSession: 99999,
  cooldownMs: 350,
  imageMaxDimension: 1920,
  retainImagesOnRequest: false,
  changeSensitivity: 0.03,
  analysisMode: 'smart-hybrid',
  maxOutputTokens: 500,
  scanRegion: DEFAULT_SCAN_REGION,
};

export const DEFAULT_USAGE_STATS: UsageStats = {
  sessionRequests: 0,
  totalCachedHits: 0,
  lastRequestTimestamp: 0,
};

export interface StudyStorageAdapter {
  getHistory(): Promise<PracticeResultRecord[]>;
  saveHistoryItem(item: PracticeResultRecord): Promise<PracticeResultRecord[]>;
  deleteHistoryItem(id: string): Promise<PracticeResultRecord[]>;
  clearHistory(): Promise<void>;
  getCachedResult(fingerprint: string): Promise<PracticeResultRecord | null>;
  cacheResult(item: PracticeResultRecord): Promise<void>;
  clearCache(): Promise<void>;
  getSettings(): Promise<ScannerSettings>;
  saveSettings(settings: ScannerSettings): Promise<void>;
}

function sanitizeRecord(raw: unknown): PracticeResultRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.id !== 'string' ||
    !r.id.trim() ||
    typeof r.question !== 'string' ||
    !r.question.trim() ||
    typeof r.answer !== 'string' ||
    typeof r.explanation !== 'string'
  ) {
    return null;
  }

  return {
    id: r.id,
    fingerprint: typeof r.fingerprint === 'string' ? r.fingerprint : '',
    question: r.question,
    recognizedText: typeof r.recognizedText === 'string' ? r.recognizedText : undefined,
    options: Array.isArray(r.options)
      ? r.options.filter((o): o is string => typeof o === 'string')
      : [],
    correctOption: typeof r.correctOption === 'string' ? r.correctOption : 'N/A',
    answer: r.answer,
    explanation: r.explanation,
    confidence:
      typeof r.confidence === 'number' && Number.isFinite(r.confidence)
        ? Math.max(0, Math.min(1, r.confidence))
        : 0.5,
    ambiguity: typeof r.ambiguity === 'string' ? r.ambiguity : undefined,
    isIncomplete: typeof r.isIncomplete === 'boolean' ? r.isIncomplete : undefined,
    processingDurationMs:
      typeof r.processingDurationMs === 'number' && Number.isFinite(r.processingDurationMs)
        ? r.processingDurationMs
        : 0,
    timestamp:
      typeof r.timestamp === 'string' && r.timestamp ? r.timestamp : new Date().toISOString(),
    savedImageDataUrl:
      typeof r.savedImageDataUrl === 'string' ? r.savedImageDataUrl : undefined,
  };
}

function openDatabase(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB is unavailable in this browser environment.'));
  }

  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_HISTORY)) {
        const historyStore = db.createObjectStore(STORE_HISTORY, { keyPath: 'id' });
        historyStore.createIndex('timestamp', 'timestamp', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_CACHE)) {
        db.createObjectStore(STORE_CACHE, { keyPath: 'fingerprint' });
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: 'key' });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error('Failed to open local IndexedDB storage.'));
  });
}

async function withStore<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  const db = await openDatabase();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    const req = fn(store);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB operation failed.'));
    tx.oncomplete = () => db.close();
    tx.onerror = () => {
      db.close();
      reject(tx.error ?? new Error('IndexedDB transaction failed.'));
    };
  });
}

export class IndexedDbStudyStorage implements StudyStorageAdapter {
  async getHistory(): Promise<PracticeResultRecord[]> {
    const rawItems = await withStore<unknown[]>(STORE_HISTORY, 'readonly', (store) =>
      store.getAll()
    );
    return rawItems
      .map(sanitizeRecord)
      .filter((item): item is PracticeResultRecord => item !== null)
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  }

  async saveHistoryItem(item: PracticeResultRecord): Promise<PracticeResultRecord[]> {
    const existing = await this.getHistory();
    const match = item.fingerprint
      ? existing.find((entry) => entry.fingerprint && entry.fingerprint === item.fingerprint)
      : undefined;

    const recordToSave: PracticeResultRecord = match
      ? { ...item, id: match.id }
      : item;

    await withStore(STORE_HISTORY, 'readwrite', (store) => store.put(recordToSave));
    return this.getHistory();
  }

  async deleteHistoryItem(id: string): Promise<PracticeResultRecord[]> {
    await withStore(STORE_HISTORY, 'readwrite', (store) => store.delete(id));
    return this.getHistory();
  }

  async clearHistory(): Promise<void> {
    await withStore(STORE_HISTORY, 'readwrite', (store) => store.clear());
  }

  async getCachedResult(fingerprint: string): Promise<PracticeResultRecord | null> {
    const raw = await withStore<unknown>(STORE_CACHE, 'readonly', (store) =>
      store.get(fingerprint)
    );
    return sanitizeRecord(raw);
  }

  async cacheResult(item: PracticeResultRecord): Promise<void> {
    // Never retain camera frame snapshots in deduplication cache
    const cacheEntry: PracticeResultRecord = {
      ...item,
      savedImageDataUrl: undefined,
    };
    await withStore(STORE_CACHE, 'readwrite', (store) => store.put(cacheEntry));
  }

  async clearCache(): Promise<void> {
    await withStore(STORE_CACHE, 'readwrite', (store) => store.clear());
  }

  async getSettings(): Promise<ScannerSettings> {
    const row = await withStore<{ key: string; value: Partial<ScannerSettings> } | undefined>(
      STORE_META,
      'readonly',
      (store) => store.get('settings')
    );
    const merged = { ...DEFAULT_SCANNER_SETTINGS, ...(row?.value ?? {}) };
    return {
      ...merged,
      scanRegion: clampScanRegion(merged.scanRegion ?? DEFAULT_SCAN_REGION),
    };
  }

  async saveSettings(settings: ScannerSettings): Promise<void> {
    await withStore(STORE_META, 'readwrite', (store) =>
      store.put({ key: 'settings', value: settings })
    );
  }
}

export const studyIndexedDb: StudyStorageAdapter = new IndexedDbStudyStorage();
