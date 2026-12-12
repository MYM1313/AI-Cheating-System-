import {
  startTransition,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
} from 'react';
import {
  Camera,
  CameraOff,
  Flashlight,
  Pause,
  Play,
  RefreshCw,
  ScanLine,
  Square,
  SwitchCamera,
  Upload,
} from 'lucide-react';
import type {
  ParsedMcqQuestion,
  PipelineDiagnostics,
  PracticeResultRecord,
  ScannerPipelineStatus,
  ScannerSettings,
  ScanRegion,
  UsageStats,
} from '../types/study';
import {
  captureImageBlobForVision,
  captureJpegForVision,
  isVideoElementReady,
  releaseFrameProcessorBuffers,
  sampleVideoSignature,
  type VisionJpegCapture,
} from '../services/vision/frameProcessor';
import { LocalVisionPipeline } from '../services/vision/localVisionPipeline';
import { SceneChangeDetector } from '../services/vision/sceneChangeDetector';
import { DEFAULT_SCAN_REGION } from '../services/vision/scanGeometry';
import {
  analyzePracticeQuestionRequest,
  PracticeApiError,
} from '../services/api/practiceClient';
import { canTriggerAiAnalysis, computeContentFingerprint } from '../utils/mcqParser';
import { studyIndexedDb } from '../services/storage/indexedDbAdapter';
import { devLog, devWarn } from '../utils/devLogger';

export type CameraHardwareState =
  | 'starting'
  | 'active'
  | 'stopped'
  | 'interrupted'
  | 'permission-denied'
  | 'unavailable'
  | 'in-use'
  | 'unsupported';

interface ContinuousScannerProps {
  settings: ScannerSettings;
  usageStats: UsageStats;
  autoStartCamera?: boolean;
  onStatusChange: (status: ScannerPipelineStatus, detail: string) => void;
  onParsedQuestionChange: (parsed: ParsedMcqQuestion | null) => void;
  onResultReady: (
    record: PracticeResultRecord,
    source: 'live-ai' | 'cached',
    saveStatus: 'saved' | 'error'
  ) => void;
  onAnalysisError: (message: string) => void;
  onUsageUpdate: (next: UsageStats) => void;
  onScanRegionChange: (region: ScanRegion) => void;
  onDiagnosticsChange?: (patch: Partial<PipelineDiagnostics>) => void;
  onExit: () => void;
}

function createRecordId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `scan_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

async function waitForVideoReady(video: HTMLVideoElement, timeoutMs = 4500): Promise<boolean> {
  if (video.readyState >= 2 && video.videoWidth > 16 && video.videoHeight > 16 && !video.ended) {
    return true;
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      video.removeEventListener('loadeddata', onReady);
      video.removeEventListener('loadedmetadata', onReady);
      video.removeEventListener('canplay', onReady);
      video.removeEventListener('resize', onReady);
      clearTimeout(timer);
      resolve(ok);
    };

    const onReady = () => {
      if (video.videoWidth > 16 && video.videoHeight > 16) {
        finish(true);
      }
    };

    const timer = setTimeout(() => {
      finish(video.videoWidth > 0 && video.videoHeight > 0);
    }, timeoutMs);

    video.addEventListener('loadedmetadata', onReady);
    video.addEventListener('loadeddata', onReady);
    video.addEventListener('canplay', onReady);
    video.addEventListener('resize', onReady);
  });
}

function yieldToNextPaint(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 120);
  });
}

export function ContinuousScanner({
  settings,
  usageStats,
  autoStartCamera = true,
  onStatusChange,
  onParsedQuestionChange,
  onResultReady,
  onAnalysisError,
  onUsageUpdate,
  onScanRegionChange,
  onDiagnosticsChange,
  onExit,
}: ContinuousScannerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const viewportContainerRef = useRef<HTMLDivElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const ocrPipelineRef = useRef<LocalVisionPipeline | null>(null);
  const detectorRef = useRef<SceneChangeDetector>(
    new SceneChangeDetector({
      changeThreshold: settings.changeSensitivity ?? 0.03,
      motionThreshold: 0.09,
      requiredStableSamples: 1,
      maxChangingSamples: 2,
    })
  );
  const analyzeAbortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const mountedRef = useRef(true);
  const acquireIdRef = useRef(0);
  const inFlightAcquireRef = useRef<Promise<void> | null>(null);
  const activeRequestSeqRef = useRef(0);

  const lastAnsweredFingerprintRef = useRef<string>('');
  const autoPickHoldUntilRef = useRef<number>(0);
  const usageRef = useRef<UsageStats>(usageStats);
  usageRef.current = usageStats;

  const settingsRef = useRef<ScannerSettings>(settings);
  settingsRef.current = settings;

  useEffect(() => {
    detectorRef.current.setChangeThreshold(settings.changeSensitivity ?? 0.06);
  }, [settings.changeSensitivity]);

  const [cameraState, setCameraState] = useState<CameraHardwareState>('starting');
  const [cameraError, setCameraError] = useState<string>('');
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [videoDevices, setVideoDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
  const [videoDimensions, setVideoDimensions] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchEnabled, setTorchEnabled] = useState(false);
  const [autoScanPaused, setAutoScanPaused] = useState(false);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [isOffline, setIsOffline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine === false : false
  );
  const [overlayHint, setOverlayHint] = useState<string>('Auto-scanning · Align question inside box');

  const isAnalyzingRef = useRef(false);
  const autoScanPausedRef = useRef(false);
  autoScanPausedRef.current = autoScanPaused;

  const updateDiag = useCallback(
    (patch: Partial<PipelineDiagnostics>) => {
      onDiagnosticsChange?.(patch);
    },
    [onDiagnosticsChange]
  );

  const getOcrPipeline = useCallback(() => {
    if (!ocrPipelineRef.current) {
      ocrPipelineRef.current = new LocalVisionPipeline();
    }
    return ocrPipelineRef.current;
  }, []);

  const stopTracks = useCallback(() => {
    acquireIdRef.current += 1;
    setTorchSupported(false);
    setTorchEnabled(false);
    setVideoDimensions({ w: 0, h: 0 });
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track stop errors
        }
      }
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    updateDiag({ videoResolution: 'none' });
  }, [updateDiag]);

  const processRecognizedQuestion = useCallback(
    async (params: {
      parsed: ParsedMcqQuestion | null;
      visionCapture: VisionJpegCapture | null;
      triggerSource: 'auto-pick' | 'manual' | 'upload';
      ocrDurationMs?: number;
    }) => {
      const { parsed, visionCapture, triggerSource, ocrDurationMs } = params;

      if (!mountedRef.current) return;

      if (parsed) {
        startTransition(() => {
          onParsedQuestionChange(parsed);
        });
        updateDiag({
          lastOcrConfidence: Math.round(parsed.confidence * 100),
          lastOcrDurationMs: ocrDurationMs ?? null,
        });
      }

      const currentSettings = settingsRef.current;
      const mode = currentSettings.analysisMode ?? 'smart-hybrid';

      // Check local IndexedDB deduplication cache first if OCR gave a valid candidate
      if (parsed?.isValidPracticeQuestion && parsed.fingerprint) {
        try {
          const cached = await studyIndexedDb.getCachedResult(parsed.fingerprint);
          if (!mountedRef.current) return;
          if (cached) {
            lastAnsweredFingerprintRef.current = parsed.fingerprint;
            const nextUsage: UsageStats = {
              ...usageRef.current,
              totalCachedHits: usageRef.current.totalCachedHits + 1,
            };
            onUsageUpdate(nextUsage);
            onStatusChange('locked-waiting-next', 'Loaded cached answer (0 AI tokens used)');
            setOverlayHint('Cached answer · Move to next question');
            onResultReady(
              { ...cached, timestamp: new Date().toISOString() },
              'cached',
              'saved'
            );
            return;
          }
        } catch {
          // Proceed normally if cache lookup fails
        }
      }

      if (navigator.onLine === false) {
        onStatusChange(
          'offline',
          'Device is offline. Local OCR preview remains available; connect to analyze with AI.'
        );
        setOverlayHint('Offline · Local OCR only');
        return;
      }

      // Decide whether to send compact normalized text or cropped scan-region JPEG
      const ocrIsCleanAndHighConf = Boolean(
        parsed?.isValidPracticeQuestion &&
          !parsed.isUncertain &&
          !parsed.isIncomplete &&
          parsed.confidence >= (currentSettings.minOcrConfidence ?? 0.62)
      );

      let useTextOnly = false;
      if (mode === 'text-only') {
        if (!parsed?.isValidPracticeQuestion) {
          if (triggerSource !== 'auto-pick') {
            onStatusChange(
              'no-question-in-view',
              parsed?.validationError || 'Text-only mode could not parse a complete question. Edit text or adjust the box.'
            );
          } else {
            autoPickHoldUntilRef.current = Date.now() + 1400;
            detectorRef.current.reset();
            onStatusChange('no-question-in-view', 'Waiting for clear question text in scan box');
          }
          setOverlayHint('Align question cleanly inside box');
          return;
        }
        useTextOnly = true;
      } else if (mode === 'smart-hybrid' && ocrIsCleanAndHighConf) {
        useTextOnly = true;
      }

      if (!useTextOnly && (!visionCapture || visionCapture.isBlankFrame || !visionCapture.base64)) {
        if (triggerSource !== 'auto-pick') {
          onStatusChange(
            'no-question-in-view',
            'Blank or dark frame captured. Adjust lighting or scan region.'
          );
          setOverlayHint('No readable frame — improve lighting');
        }
        return;
      }

      if (visionCapture) {
        updateDiag({ lastCaptureSizeKb: visionCapture.sizeKb });
      }

      const nowMs = Date.now();
      const gate = canTriggerAiAnalysis({
        nowMs,
        lastRequestMs: usageRef.current.lastRequestTimestamp,
        cooldownMs: currentSettings.cooldownMs,
        sessionUsed: usageRef.current.sessionRequests,
        maxSessionRequests: currentSettings.maxRequestsPerSession,
      });

      if (!gate.allowed) {
        if (gate.reason === 'limit-reached') {
          onStatusChange(
            'limit-reached',
            `Session cap reached (${currentSettings.maxRequestsPerSession} AI calls). Adjust in Settings.`
          );
          setOverlayHint('Session limit reached');
          return;
        }
        if (triggerSource === 'auto-pick') {
          detectorRef.current.reset();
          const waitSec = Math.ceil((gate.waitMs ?? 1000) / 1000);
          onStatusChange('throttled', `Cooldown active (${waitSec}s remaining)`);
          setOverlayHint(`Ready in ${waitSec}s...`);
          return;
        }
      }

      // Guard against concurrent overlapping requests overwriting newer state
      analyzeAbortRef.current?.abort();
      const controller = new AbortController();
      analyzeAbortRef.current = controller;
      const reqSeq = ++activeRequestSeqRef.current;

      isAnalyzingRef.current = true;
      setIsAnalyzing(true);
      onStatusChange(
        'processing-question',
        useTextOnly
          ? 'Sending compact OCR text to AI...'
          : 'Solving cropped question region with AI Vision...'
      );
      setOverlayHint(useTextOnly ? 'Solving OCR text...' : 'Solving cropped image...');

      try {
        const apiRes = await analyzePracticeQuestionRequest(
          useTextOnly && parsed
            ? {
                question: parsed.question,
                options: parsed.options,
                recognizedText: parsed.rawText,
                maxOutputTokens: currentSettings.maxOutputTokens,
              }
            : {
                imageBase64: visionCapture!.base64,
                mimeType: visionCapture!.mimeType,
                question: parsed?.question || undefined,
                maxOutputTokens: currentSettings.maxOutputTokens,
              },
          { signal: controller.signal }
        );

        if (!mountedRef.current || reqSeq !== activeRequestSeqRef.current) return;

        const nextUsage: UsageStats = {
          ...usageRef.current,
          sessionRequests: usageRef.current.sessionRequests + 1,
          lastRequestTimestamp: Date.now(),
        };
        onUsageUpdate(nextUsage);

        updateDiag({
          lastApiDurationMs: apiRes.durationMs,
          lastApiStatus: '200 OK',
        });

        if (!apiRes.data.hasQuestion || !apiRes.data.question) {
          autoPickHoldUntilRef.current = Date.now() + 2000;
          detectorRef.current.reset();
          onStatusChange(
            'no-question-in-view',
            'No complete question detected yet — keeping auto-scan active'
          );
          setOverlayHint('Auto-watching · Align question inside box');
          return;
        }

        const fingerprint =
          apiRes.fingerprint ||
          computeContentFingerprint(apiRes.data.question, apiRes.data.options);

        // Preserve honest OCR uncertainty/missing-text metadata alongside AI result
        const combinedAmbiguity = [
          apiRes.data.ambiguity,
          ...(parsed?.uncertaintyReasons ?? []),
        ]
          .filter(Boolean)
          .join(' ')
          .trim();

        const isUncertain =
          apiRes.data.isIncomplete ||
          Boolean(apiRes.data.ambiguity) ||
          Boolean(parsed?.isIncomplete);

        onParsedQuestionChange({
          rawText:
            parsed?.rawText || [apiRes.data.question, ...apiRes.data.options].join('\n'),
          normalizedText: apiRes.data.question.toLowerCase(),
          question: apiRes.data.question,
          options: apiRes.data.options,
          confidence: parsed?.confidence ?? apiRes.data.confidence,
          isValidPracticeQuestion: true,
          isUncertain,
          isIncomplete: apiRes.data.isIncomplete || Boolean(parsed?.isIncomplete),
          uncertaintyReasons: combinedAmbiguity ? [combinedAmbiguity] : [],
          fingerprint,
        });

        const isSameAsLast =
          triggerSource === 'auto-pick' &&
          lastAnsweredFingerprintRef.current === fingerprint;

        const record: PracticeResultRecord = {
          id: createRecordId(),
          fingerprint,
          question: apiRes.data.question,
          recognizedText: parsed?.rawText,
          ocrConfidence: parsed?.confidence,
          sourceMode: useTextOnly ? 'ocr-text' : 'vision-crop',
          options: apiRes.data.options,
          correctOption: apiRes.data.correctOption,
          answer: apiRes.data.answer,
          explanation: apiRes.data.explanation,
          confidence: apiRes.data.confidence,
          ambiguity: combinedAmbiguity || undefined,
          isIncomplete: apiRes.data.isIncomplete || Boolean(parsed?.isIncomplete),
          processingDurationMs: apiRes.durationMs,
          timestamp: new Date().toISOString(),
          savedImageDataUrl:
            currentSettings.retainImagesOnRequest && visionCapture
              ? visionCapture.dataUrl
              : undefined,
        };

        let saveStatus: 'saved' | 'error' = 'saved';
        if (!isSameAsLast) {
          lastAnsweredFingerprintRef.current = fingerprint;
          try {
            await studyIndexedDb.cacheResult(record);
            await studyIndexedDb.saveHistoryItem(record);
          } catch {
            saveStatus = 'error';
          }
        }

        onStatusChange(
          'locked-waiting-next',
          'Answered — move to next question when ready'
        );
        setOverlayHint('Answered · Move to next question');
        onResultReady(record, isSameAsLast ? 'cached' : 'live-ai', saveStatus);
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        if (reqSeq !== activeRequestSeqRef.current) {
          return;
        }
        if (err instanceof PracticeApiError) {
          updateDiag({ lastApiStatus: `${err.code}${err.status ? ` (${err.status})` : ''}` });
          if (err.code === 'NETWORK_ERROR') {
            onStatusChange('network-error', err.message);
            autoPickHoldUntilRef.current = Date.now() + 3500;
            detectorRef.current.reset();
          } else if (err.code === 'QUOTA_EXCEEDED') {
            const backoffMs = err.retryAfterMs ?? 8000;
            onStatusChange('quota-exceeded', err.message);
            autoPickHoldUntilRef.current = Date.now() + backoffMs;
          } else {
            onStatusChange('error', err.message);
            autoPickHoldUntilRef.current = Date.now() + 3000;
            detectorRef.current.reset();
          }
          onAnalysisError(err.message);
        } else {
          const message = err instanceof Error ? err.message : 'Failed to analyze question.';
          updateDiag({ lastApiStatus: 'ERROR' });
          onStatusChange('error', message);
          onAnalysisError(message);
          autoPickHoldUntilRef.current = Date.now() + 3000;
          detectorRef.current.reset();
        }
        setOverlayHint('Auto-retrying · Hold steady over question');
      } finally {
        if (reqSeq === activeRequestSeqRef.current) {
          isAnalyzingRef.current = false;
          if (mountedRef.current) {
            setIsAnalyzing(false);
          }
        }
      }
    },
    [
      onAnalysisError,
      onParsedQuestionChange,
      onResultReady,
      onStatusChange,
      onUsageUpdate,
      updateDiag,
    ]
  );

  const runLiveFrameCapturePipeline = useCallback(
    async (video: HTMLVideoElement, triggerSource: 'auto-pick' | 'manual') => {
      if (!isVideoElementReady(video) || isAnalyzingRef.current) return;

      const currentSettings = settingsRef.current;
      const mode = currentSettings.analysisMode ?? 'smart-hybrid';

      // Capture cropped JPEG synchronously before async OCR so the exact frame matches
      let visionCapture: VisionJpegCapture | null = null;
      try {
        visionCapture = captureJpegForVision(
          video,
          video.videoWidth,
          video.videoHeight,
          currentSettings.imageMaxDimension,
          0.85,
          {
            scanRegion: currentSettings.scanRegion,
            objectFit: 'contain',
            viewportWidth: video.clientWidth,
            viewportHeight: video.clientHeight,
          }
        );
      } catch (err: unknown) {
        devWarn('frame-capture-error', {
          message: err instanceof Error ? err.message : 'Capture failed',
        });
        return;
      }

      if (visionCapture.isBlankFrame) {
        if (triggerSource === 'manual') {
          onStatusChange('no-question-in-view', 'Blank or dark frame. Improve lighting.');
        }
        return;
      }

      let parsed: ParsedMcqQuestion | null = null;
      let ocrDurationMs: number | undefined;

      if (mode !== 'vision-fallback') {
        try {
          onStatusChange('ocr-scanning', 'Running local OCR on scan region...');
          setOverlayHint('Reading text locally...');
          // Yield a paint frame so the status banner updates immediately without touch/scroll
          await yieldToNextPaint();
          if (!mountedRef.current || !isVideoElementReady(video)) return;

          const ocrResult = await getOcrPipeline().recognizeVideoFrame(video, {
            maxDimension: currentSettings.imageMaxDimension,
            minConfidence: currentSettings.minOcrConfidence,
            scanRegion: currentSettings.scanRegion,
            objectFit: 'contain',
          });

          if (!mountedRef.current) return;
          if (ocrResult) {
            parsed = ocrResult.parsed;
            ocrDurationMs = ocrResult.ocrDurationMs;
          }
        } catch (ocrErr: unknown) {
          devWarn('ocr-fallback-to-vision', {
            message: ocrErr instanceof Error ? ocrErr.message : 'OCR worker error',
          });
        }
      }

      await processRecognizedQuestion({
        parsed,
        visionCapture,
        triggerSource,
        ocrDurationMs,
      });
    },
    [getOcrPipeline, onStatusChange, processRecognizedQuestion]
  );

  const startCameraStream = useCallback(
    async (opts?: { deviceId?: string | null; facing?: 'environment' | 'user' }) => {
      if (
        typeof navigator === 'undefined' ||
        !navigator.mediaDevices ||
        typeof navigator.mediaDevices.getUserMedia !== 'function'
      ) {
        const isInsecure = typeof window !== 'undefined' && window.isSecureContext === false;
        setCameraState('unsupported');
        updateDiag({ cameraState: 'unsupported' });
        setCameraError(
          isInsecure
            ? 'Camera access requires a secure HTTPS connection. Open the deployed HTTPS URL or upload a practice image file below.'
            : 'Browser does not support MediaDevices camera access. You can upload an image file below.'
        );
        onStatusChange(
          'error',
          isInsecure
            ? 'HTTPS required for live camera — image upload available'
            : 'Camera API unsupported in this browser'
        );
        return;
      }

      stopTracks();
      detectorRef.current.reset();
      const myAcquireId = acquireIdRef.current;

      if (inFlightAcquireRef.current) {
        await inFlightAcquireRef.current.catch(() => undefined);
        if (!mountedRef.current || myAcquireId !== acquireIdRef.current) {
          return;
        }
      }

      const runAcquire = async () => {
        setCameraState('starting');
        updateDiag({ cameraState: 'starting', detectorState: 'waiting-initial' });
        setCameraError('');
        onStatusChange('camera-starting', 'Starting live camera...');

        const targetFacing = opts?.facing ?? facingMode;
        const targetDeviceId = opts?.deviceId !== undefined ? opts.deviceId : selectedDeviceId;

        const preferredConstraints: MediaTrackConstraints = targetDeviceId
          ? {
              deviceId: { exact: targetDeviceId },
              width: { ideal: 1920, max: 3840 },
              height: { ideal: 1080, max: 2160 },
            }
          : {
              facingMode: { ideal: targetFacing },
              width: { ideal: 1920, max: 3840 },
              height: { ideal: 1080, max: 2160 },
            };

        let acquiredStream: MediaStream | null = null;
        try {
          devLog('camera-getUserMedia-request', {
            targetFacing,
            hasDeviceId: Boolean(targetDeviceId),
          });
          try {
            acquiredStream = await navigator.mediaDevices.getUserMedia({
              video: preferredConstraints,
              audio: false,
            });
          } catch (constraintErr: unknown) {
            const errName = (constraintErr as { name?: string })?.name ?? '';
            if (
              errName === 'OverconstrainedError' ||
              errName === 'ConstraintNotSatisfiedError'
            ) {
              // Graceful constraint fallback on devices rejecting ideal/exact resolution
              acquiredStream = await navigator.mediaDevices.getUserMedia({
                video: targetDeviceId ? true : { facingMode: { ideal: targetFacing } },
                audio: false,
              });
            } else {
              throw constraintErr;
            }
          }

          if (!mountedRef.current || myAcquireId !== acquireIdRef.current) {
            for (const track of acquiredStream.getTracks()) {
              try {
                track.stop();
              } catch {
                // ignore
              }
            }
            return;
          }

          streamRef.current = acquiredStream;
          const video = videoRef.current;
          if (!video) {
            stopTracks();
            return;
          }

          video.srcObject = acquiredStream;
          await video.play().catch(() => undefined);

          const ready = await waitForVideoReady(video);
          if (!mountedRef.current || myAcquireId !== acquireIdRef.current) {
            return;
          }

          if (!ready) {
            throw new Error('Camera stream started, but video frames never became ready.');
          }

          setVideoDimensions({ w: video.videoWidth, h: video.videoHeight });

          const [track] = acquiredStream.getVideoTracks();
          if (track) {
            try {
              const caps = track.getCapabilities?.() as MediaTrackCapabilities & {
                torch?: boolean;
              };
              setTorchSupported(Boolean(caps?.torch));
            } catch {
              setTorchSupported(false);
            }

            track.addEventListener('ended', () => {
              if (!mountedRef.current) return;
              streamRef.current = null;
              setTorchSupported(false);
              setTorchEnabled(false);
              setCameraState('interrupted');
              updateDiag({ cameraState: 'interrupted', videoResolution: 'none' });
              setCameraError('Camera stream disconnected or ended by the browser/OS.');
              onStatusChange('paused', 'Camera disconnected');
            });
          }

          if (typeof navigator.mediaDevices.enumerateDevices === 'function') {
            const all = await navigator.mediaDevices.enumerateDevices().catch(() => []);
            if (mountedRef.current && myAcquireId === acquireIdRef.current) {
              setVideoDevices(all.filter((d) => d.kind === 'videoinput'));
            }
          }

          const resolution = `${video.videoWidth}x${video.videoHeight}`;
          setCameraState('active');
          updateDiag({ cameraState: 'active', videoResolution: resolution });
          devLog('camera-ready', { resolution });

          onStatusChange(
            'watching-scene',
            'Auto-scanning live — align question inside the scan box'
          );
          setOverlayHint('Auto-scanning · Align question inside box');
        } catch (err: unknown) {
          if (acquiredStream) {
            for (const track of acquiredStream.getTracks()) {
              try {
                track.stop();
              } catch {
                // ignore
              }
            }
          }
          if (!mountedRef.current || myAcquireId !== acquireIdRef.current) {
            return;
          }

          stopTracks();
          const domErr = err as { name?: string; message?: string };
          const name = domErr?.name ?? '';
          devWarn('camera-error', { name, message: domErr?.message });

          let nextState: CameraHardwareState = 'unavailable';
          let message = domErr?.message || 'Unable to access camera.';

          if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
            nextState = 'permission-denied';
            message =
              'Camera permission denied. Allow camera access in browser settings or upload an image file below.';
          } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
            nextState = 'unavailable';
            message = 'No camera detected on this device. You can upload a practice image below.';
          } else if (name === 'NotReadableError' || name === 'TrackStartError') {
            nextState = 'in-use';
            message = 'Camera is currently in use by another application or browser tab.';
          }

          setCameraState(nextState);
          updateDiag({ cameraState: nextState, videoResolution: 'none' });
          setCameraError(message);
          onStatusChange('error', 'Camera unavailable — image upload available');
        }
      };

      const promise = runAcquire();
      inFlightAcquireRef.current = promise;
      try {
        await promise;
      } finally {
        if (inFlightAcquireRef.current === promise) {
          inFlightAcquireRef.current = null;
        }
      }
    },
    [facingMode, onStatusChange, selectedDeviceId, stopTracks, updateDiag]
  );

  // Lifecycle: camera auto-start, tab visibility pause, network recovery, and full cleanup
  useEffect(() => {
    mountedRef.current = true;

    if (autoStartCamera) {
      void startCameraStream();
    } else {
      setCameraState('stopped');
      updateDiag({ cameraState: 'stopped' });
    }

    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        analyzeAbortRef.current?.abort();
        activeRequestSeqRef.current += 1;
        isAnalyzingRef.current = false;
        setIsAnalyzing(false);
        if (streamRef.current) {
          stopTracks();
          setCameraState('interrupted');
          updateDiag({ cameraState: 'interrupted' });
          setCameraError(
            'Camera paused automatically when tab went to background or screen locked.'
          );
          onStatusChange('paused', 'Paused while tab was hidden — click Resume Camera');
        }
      }
    };

    const handlePageHide = () => {
      analyzeAbortRef.current?.abort();
      stopTracks();
    };

    const handleOffline = () => {
      setIsOffline(true);
      onStatusChange('offline', 'Network offline — local OCR available, AI paused');
      setOverlayHint('Offline · Waiting for connection');
    };

    const handleOnline = () => {
      setIsOffline(false);
      detectorRef.current.reset();
      if (streamRef.current) {
        onStatusChange('watching-scene', 'Connection restored — auto-scanning active');
        setOverlayHint('Connection restored · Auto-scanning');
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);

    return () => {
      mountedRef.current = false;
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
      analyzeAbortRef.current?.abort();
      activeRequestSeqRef.current += 1;
      stopTracks();
      void ocrPipelineRef.current?.dispose();
      ocrPipelineRef.current = null;
      releaseFrameProcessorBuffers();
      updateDiag({ cameraState: 'stopped' });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Non-blocking sequential scene-change & OCR loop (yields between frames; never overlaps)
  useEffect(() => {
    if (cameraState !== 'active' || autoScanPaused || isOffline) {
      return;
    }

    let cancelled = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;

    const tick = async () => {
      if (cancelled || !mountedRef.current) return;

      const video = videoRef.current;
      if (
        video &&
        isVideoElementReady(video) &&
        !isAnalyzingRef.current &&
        !autoScanPausedRef.current &&
        Date.now() >= autoPickHoldUntilRef.current
      ) {
        const signature = sampleVideoSignature(
          video,
          settingsRef.current.scanRegion,
          'contain'
        );
        if (signature) {
          const evalResult = detectorRef.current.evaluateFrame(signature, isAnalyzingRef.current);

          updateDiag({
            detectorState: evalResult.state,
            lastSceneDelta: Number(evalResult.sceneDelta.toFixed(3)),
          });

          if (evalResult.action === 'skip-blank') {
            setOverlayHint('Lens covered or blank scan region');
          } else if (evalResult.action === 'wait-motion') {
            if (evalResult.reason === 'scene-changing' || evalResult.reason === 'stabilizing') {
              onStatusChange('stabilizing', 'New question detected — hold steady...');
              setOverlayHint('New question detected · Hold steady');
            } else {
              setOverlayHint('Stabilizing frame...');
            }
          } else if (evalResult.action === 'auto-pick') {
            devLog('auto-pick-triggered', {
              reason: evalResult.reason,
              sceneDelta: Number(evalResult.sceneDelta.toFixed(3)),
            });
            await runLiveFrameCapturePipeline(video, 'auto-pick');
          }
        }
      }

      if (!cancelled && mountedRef.current) {
        const delayMs = Math.max(250, Math.min(1200, settingsRef.current.samplingIntervalMs));
        await yieldToNextPaint();
        if (!cancelled && mountedRef.current) {
          timerId = setTimeout(() => {
            void tick();
          }, delayMs);
        }
      }
    };

    timerId = setTimeout(() => {
      void tick();
    }, 180);

    return () => {
      cancelled = true;
      if (timerId !== null) clearTimeout(timerId);
    };
  }, [
    autoScanPaused,
    cameraState,
    isOffline,
    onStatusChange,
    runLiveFrameCapturePipeline,
    updateDiag,
  ]);

  const handleToggleAutoScan = () => {
    setAutoScanPaused((prev) => {
      const next = !prev;
      if (next) {
        analyzeAbortRef.current?.abort();
        activeRequestSeqRef.current += 1;
        isAnalyzingRef.current = false;
        setIsAnalyzing(false);
        onStatusChange('paused', 'Auto-scanning paused (camera preview live)');
        setOverlayHint('Auto-scan paused');
      } else {
        detectorRef.current.reset();
        onStatusChange('watching-scene', 'Auto-scanning resumed — align question inside box');
        setOverlayHint('Auto-scanning · Align question inside box');
      }
      return next;
    });
  };

  const handleStopOrStartCamera = () => {
    if (cameraState === 'active') {
      analyzeAbortRef.current?.abort();
      activeRequestSeqRef.current += 1;
      isAnalyzingRef.current = false;
      setIsAnalyzing(false);
      stopTracks();
      detectorRef.current.reset();
      setCameraState('stopped');
      updateDiag({ cameraState: 'stopped', detectorState: 'idle' });
      setCameraError('Camera stopped. Click Start Camera to resume scanning.');
      onStatusChange('paused', 'Camera stopped');
    } else {
      setAutoScanPaused(false);
      void startCameraStream();
    }
  };

  const handleManualPickNow = () => {
    const video = videoRef.current;
    if (!video || !isVideoElementReady(video) || isAnalyzingRef.current) return;

    const sig = sampleVideoSignature(video, settings.scanRegion, 'contain');
    if (sig) {
      detectorRef.current.markCaptured(sig);
    }
    void runLiveFrameCapturePipeline(video, 'manual');
  };

  const handleToggleTorch = async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track || !torchSupported) return;
    const next = !torchEnabled;
    try {
      await track.applyConstraints({
        advanced: [{ torch: next } as MediaTrackConstraintSet],
      });
      setTorchEnabled(next);
    } catch {
      setTorchSupported(false);
    }
  };

  const handleSwitchCamera = async () => {
    if (videoDevices.length > 1 && streamRef.current) {
      const currentTrack = streamRef.current.getVideoTracks()[0];
      const currentId = currentTrack?.getSettings().deviceId;
      const idx = videoDevices.findIndex((d) => d.deviceId === currentId);
      const next = videoDevices[(idx + 1) % videoDevices.length];
      if (next) {
        setSelectedDeviceId(next.deviceId);
        await startCameraStream({ deviceId: next.deviceId });
        return;
      }
    }

    const nextFacing = facingMode === 'environment' ? 'user' : 'environment';
    setFacingMode(nextFacing);
    setSelectedDeviceId(null);
    await startCameraStream({ deviceId: null, facing: nextFacing });
  };

  const handleFallbackUpload = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    onStatusChange('capturing-frame', 'Preparing uploaded practice image...');
    try {
      const visionCapture = await captureImageBlobForVision(file, settings.imageMaxDimension);
      let parsed: ParsedMcqQuestion | null = null;
      let ocrDurationMs: number | undefined;

      if (settings.analysisMode !== 'vision-fallback') {
        try {
          onStatusChange('ocr-scanning', 'Running local OCR on uploaded image...');
          const ocrRes = await getOcrPipeline().recognizeImageBlob(file, {
            maxDimension: settings.imageMaxDimension,
            minConfidence: settings.minOcrConfidence,
          });
          parsed = ocrRes.parsed;
          ocrDurationMs = ocrRes.ocrDurationMs;
        } catch {
          // Vision fallback handles image cleanly if OCR fails
        }
      }

      await processRecognizedQuestion({
        parsed,
        visionCapture,
        triggerSource: 'upload',
        ocrDurationMs,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to process selected image.';
      onStatusChange('error', msg);
      onAnalysisError(msg);
    }
  };

  const isLive = cameraState === 'active';

  return (
    <div className="w-full rounded-2xl border border-[#E5E7EB] bg-white overflow-hidden flex flex-col">
      {/* Camera Status Header */}
      <div className="flex items-center justify-between gap-3 px-4 py-2.5 bg-white border-b border-[#E5E7EB]">
        <div className="flex items-center gap-2 text-xs font-medium text-[#171717] min-w-0">
          {isLive ? (
            <Camera className="w-4 h-4 text-[#16A34A] shrink-0" aria-hidden="true" />
          ) : (
            <CameraOff className="w-4 h-4 text-[#737373] shrink-0" aria-hidden="true" />
          )}
          <span className="truncate">
            {isOffline
              ? 'Offline · Local OCR Only'
              : cameraState === 'active'
                ? autoScanPaused
                  ? 'Camera Live (Paused)'
                  : 'Auto-Scan Active'
                : cameraState === 'starting'
                  ? 'Camera Starting'
                  : cameraState === 'stopped'
                    ? 'Camera Stopped'
                    : 'Camera Inactive'}
          </span>
        </div>

        <button
          type="button"
          onClick={() => {
            analyzeAbortRef.current?.abort();
            stopTracks();
            onExit();
          }}
          className="min-h-[38px] px-3 py-1.5 rounded-lg text-xs font-medium text-[#52525B] hover:text-[#171717] hover:bg-[#F7F8FA] transition-colors whitespace-nowrap shrink-0"
        >
          Stop &amp; Exit
        </button>
      </div>

      {/* Centered Aspect-Preserving Immersive Tall Video Preview (.continuous-scanner-video) */}
      <div
        ref={viewportContainerRef}
        className="continuous-scanner-video relative w-full h-[72dvh] sm:h-[84dvh] lg:h-[90vh] min-h-[520px] max-h-[920px] bg-[#111827] flex items-center justify-center overflow-hidden"
      >
        <video
          ref={videoRef}
          playsInline
          muted
          autoPlay
          onResize={(e) => {
            const v = e.currentTarget;
            if (v.videoWidth > 16 && v.videoHeight > 16) {
              setVideoDimensions({ w: v.videoWidth, h: v.videoHeight });
              updateDiag({ videoResolution: `${v.videoWidth}x${v.videoHeight}` });
            }
          }}
          aria-label="Continuous practice scanner live camera preview"
          className={`w-full h-full object-contain bg-[#111827] ${isLive ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}
        />

        {/* Camera Permission / Unavailable / Stopped Fallback */}
        {!isLive && (
          <div className="absolute inset-0 flex items-center justify-center p-4 bg-[#F7F8FA]">
            <div className="w-full max-w-sm rounded-xl border border-[#E5E7EB] bg-white p-5 text-center space-y-3.5">
              <div className="mx-auto w-10 h-10 rounded-xl bg-[#F7F8FA] border border-[#E5E7EB] flex items-center justify-center text-[#171717]">
                {cameraState === 'starting' ? (
                  <RefreshCw className="w-5 h-5 animate-spin text-[#6D5DFB]" aria-hidden="true" />
                ) : (
                  <CameraOff className="w-5 h-5" aria-hidden="true" />
                )}
              </div>

              <div className="space-y-1">
                <h2 className="text-sm font-semibold text-[#171717]">
                  {cameraState === 'starting'
                    ? 'Starting Live Camera'
                    : cameraState === 'permission-denied'
                      ? 'Camera Permission Required'
                      : cameraState === 'stopped'
                        ? 'Camera Stopped'
                        : cameraState === 'interrupted'
                          ? 'Camera Paused'
                          : cameraState === 'in-use'
                            ? 'Camera In Use'
                            : 'Camera Unavailable'}
                </h2>
                <p className="text-xs text-[#52525B] leading-relaxed">
                  {cameraState === 'starting'
                    ? 'Accept the browser camera prompt to begin scanning.'
                    : cameraError}
                </p>
              </div>

              <div className="flex flex-col sm:flex-row gap-2">
                {cameraState !== 'starting' && cameraState !== 'unsupported' && (
                  <button
                    type="button"
                    onClick={() => void startCameraStream()}
                    className="flex-1 min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-[#6D5DFB] hover:bg-[#5B4CE6] text-white text-xs font-medium transition-colors whitespace-nowrap"
                  >
                    <Camera className="w-4 h-4" aria-hidden="true" />
                    {cameraState === 'stopped'
                      ? 'Start Camera'
                      : cameraState === 'interrupted'
                        ? 'Resume Camera'
                        : 'Retry Camera'}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="flex-1 min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl border border-[#E5E7EB] bg-white hover:bg-[#F7F8FA] text-[#171717] text-xs font-medium transition-colors whitespace-nowrap"
                >
                  <Upload className="w-4 h-4" aria-hidden="true" />
                  Scan Image File
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Hidden Fallback File Input */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/jpeg,image/png,image/webp"
        onChange={(e) => void handleFallbackUpload(e)}
        className="sr-only"
        aria-label="Scan practice image file"
      />

      {/* Primary Camera Controls (Zero Overlap with Video Preview, >=44px Mobile Hitboxes) */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 sm:px-4 py-2.5 bg-white border-t border-[#E5E7EB]">
        <div className="flex items-center gap-1.5 sm:gap-2">
          <button
            type="button"
            onClick={handleToggleAutoScan}
            disabled={!isLive}
            className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3 sm:px-4 py-2 rounded-xl bg-[#6D5DFB] hover:bg-[#5B4CE6] disabled:opacity-45 text-white text-xs sm:text-sm font-medium transition-colors whitespace-nowrap shrink-0"
          >
            {autoScanPaused ? (
              <>
                <Play className="w-4 h-4" aria-hidden="true" />
                <span>Resume Auto</span>
              </>
            ) : (
              <>
                <Pause className="w-4 h-4" aria-hidden="true" />
                <span>Pause Auto</span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={handleStopOrStartCamera}
            disabled={cameraState === 'starting'}
            className="min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl border border-[#E5E7EB] bg-white hover:bg-[#F7F8FA] disabled:opacity-45 text-[#171717] text-xs sm:text-sm font-medium transition-colors whitespace-nowrap shrink-0"
          >
            {isLive ? (
              <>
                <Square className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                <span>Stop</span>
              </>
            ) : (
              <>
                <Camera className="w-4 h-4" aria-hidden="true" />
                <span>Start</span>
              </>
            )}
          </button>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2">
          <button
            type="button"
            onClick={handleManualPickNow}
            disabled={!isLive || isAnalyzing}
            aria-label="Scan current frame immediately"
            title="Scan current frame immediately"
            className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3 rounded-xl border border-[#E5E7EB] bg-white hover:bg-[#F7F8FA] disabled:opacity-45 text-[#171717] text-xs font-medium transition-colors whitespace-nowrap shrink-0"
          >
            <ScanLine className="w-4 h-4" aria-hidden="true" />
            <span className="hidden sm:inline">Scan Frame</span>
          </button>

          {torchSupported && (
            <button
              type="button"
              onClick={() => void handleToggleTorch()}
              disabled={!isLive}
              aria-label={torchEnabled ? 'Turn off flashlight' : 'Turn on flashlight'}
              aria-pressed={torchEnabled}
              title={torchEnabled ? 'Turn off flashlight' : 'Turn on flashlight'}
              className={`min-w-[44px] min-h-[44px] inline-flex items-center justify-center px-3 rounded-xl border transition-colors shrink-0 ${
                torchEnabled
                  ? 'border-[#6D5DFB] bg-[#6D5DFB]/10 text-[#6D5DFB]'
                  : 'border-[#E5E7EB] bg-white hover:bg-[#F7F8FA] text-[#171717]'
              }`}
            >
              <Flashlight className="w-4 h-4" aria-hidden="true" />
            </button>
          )}

          <button
            type="button"
            onClick={() => void handleSwitchCamera()}
            disabled={!isLive}
            aria-label="Switch camera"
            title="Switch camera"
            className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center px-3 rounded-xl border border-[#E5E7EB] bg-white hover:bg-[#F7F8FA] disabled:opacity-45 text-[#171717] text-xs font-medium transition-colors whitespace-nowrap shrink-0"
          >
            <SwitchCamera className="w-4 h-4" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            aria-label="Upload image file"
            title="Upload image file"
            className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center px-3 rounded-xl border border-[#E5E7EB] bg-white hover:bg-[#F7F8FA] text-[#171717] text-xs font-medium transition-colors whitespace-nowrap shrink-0"
          >
            <Upload className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );
}
