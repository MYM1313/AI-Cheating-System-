export type AppView = 'home' | 'scanner' | 'history' | 'settings';

export type ScannerPipelineStatus =
  | 'idle'
  | 'camera-starting'
  | 'camera-ready'
  | 'watching-scene'
  | 'stabilizing'
  | 'capturing-frame'
  | 'processing-question'
  | 'preparing-explanation'
  | 'completed'
  | 'locked-waiting-next'
  | 'no-question-in-view'
  | 'duplicate'
  | 'throttled'
  | 'limit-reached'
  | 'network-error'
  | 'quota-exceeded'
  | 'paused'
  | 'error';

export interface ParsedMcqQuestion {
  rawText: string;
  normalizedText: string;
  question: string;
  options: string[];
  confidence: number; // 0..1
  isValidPracticeQuestion: boolean;
  isUncertain: boolean;
  isIncomplete: boolean;
  uncertaintyReasons: string[];
  validationError?: string;
  fingerprint: string;
}

export interface AnalyzeResponse {
  hasQuestion: boolean;
  question: string;
  options: string[];
  correctOption: string;
  answer: string;
  explanation: string;
  confidence: number;
  ambiguity: string;
  isIncomplete: boolean;
}

export interface PracticeResultRecord {
  id: string;
  fingerprint: string;
  question: string;
  recognizedText?: string;
  options: string[];
  correctOption: string;
  answer: string;
  explanation: string;
  confidence: number;
  ambiguity?: string;
  isIncomplete?: boolean;
  processingDurationMs: number;
  timestamp: string;
  savedImageDataUrl?: string;
}

export interface ScannerSettings {
  samplingIntervalMs: number;
  minOcrConfidence: number;
  maxRequestsPerSession: number;
  cooldownMs: number;
  imageMaxDimension: number;
  retainImagesOnRequest: boolean;
  changeSensitivity: number; // 0.10 (sensitive) .. 0.22 (strict)
}

export interface UsageStats {
  sessionRequests: number;
  totalCachedHits: number;
  lastRequestTimestamp: number;
}

export interface PipelineDiagnostics {
  cameraState: string;
  videoResolution: string;
  detectorState: string;
  lastSceneDelta: number | null;
  lastCaptureSizeKb: number | null;
  apiHealthOk: boolean | null;
  apiConfigured: boolean | null;
  lastApiDurationMs: number | null;
  lastApiStatus: string;
}
