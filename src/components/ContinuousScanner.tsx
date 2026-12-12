import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react';
import {
  Camera,
  CameraOff,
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
  UsageStats,
} from '../types/study';
import {
  captureImageBlobForVision,
  captureJpegForVision,
  isVideoElementReady,
  sampleVideoSignature,
  type VisionJpegCapture,
} from '../services/vision/frameProcessor';
import { SceneChangeDetector } from '../services/vision/sceneChangeDetector';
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
  if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0 && !video.ended) {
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
      clearTimeout(timer);
      resolve(ok);
    };

    const onReady = () => {
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        finish(true);
      }
    };

    const timer = setTimeout(() => {
      finish(video.videoWidth > 0 && video.videoHeight > 0);
    }, timeoutMs);

    video.addEventListener('loadedmetadata', onReady);
    video.addEventListener('loadeddata', onReady);
    video.addEventListener('canplay', onReady);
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
  onDiagnosticsChange,
  onExit,
}: ContinuousScannerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const detectorRef = useRef<SceneChangeDetector>(
    new SceneChangeDetector({
      changeThreshold: settings.changeSensitivity ?? 0.06,
      motionThreshold: 0.075,
      requiredStableSamples: 2,
      maxChangingSamples: 6,
    })
  );
  const analyzeAbortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const mountedRef = useRef(true);
  const acquireIdRef = useRef(0);
  const inFlightAcquireRef = useRef<Promise<void> | null>(null);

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
  const [autoScanPaused, setAutoScanPaused] = useState(false);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [overlayHint, setOverlayHint] = useState<string>('Auto-scanning · Point at a question');

  const isAnalyzingRef = useRef(false);
  const autoScanPausedRef = useRef(false);
  autoScanPausedRef.current = autoScanPaused;

  const updateDiag = useCallback(
    (patch: Partial<PipelineDiagnostics>) => {
      onDiagnosticsChange?.(patch);
    },
    [onDiagnosticsChange]
  );

  const stopTracks = useCallback(() => {
    acquireIdRef.current += 1;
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

  const analyzeCapturedImage = useCallback(
    async (capture: VisionJpegCapture, triggerSource: 'auto-pick' | 'manual' | 'upload') => {
      if (capture.isBlankFrame || !capture.base64) {
        if (triggerSource !== 'auto-pick') {
          onStatusChange(
            'no-question-in-view',
            'Blank or dark frame captured. Point camera at a well-lit question.'
          );
          setOverlayHint('No readable frame — improve lighting');
        }
        return;
      }

      updateDiag({
        lastCaptureSizeKb: capture.sizeKb,
      });

      const nowMs = Date.now();
      const gate = canTriggerAiAnalysis({
        nowMs,
        lastRequestMs: usageRef.current.lastRequestTimestamp,
        cooldownMs: settingsRef.current.cooldownMs,
        sessionUsed: usageRef.current.sessionRequests,
        maxSessionRequests: settingsRef.current.maxRequestsPerSession,
      });

      if (!gate.allowed) {
        if (gate.reason === 'limit-reached') {
          onStatusChange(
            'limit-reached',
            `Session limit reached (${settingsRef.current.maxRequestsPerSession} AI scans). Increase in Settings.`
          );
          setOverlayHint('Session limit reached');
          return;
        }
        if (triggerSource === 'auto-pick') {
          // Re-arm detector so once cooldown clears, the new steady question is picked automatically
          detectorRef.current.reset();
          const waitSec = Math.ceil((gate.waitMs ?? 1000) / 1000);
          onStatusChange('throttled', `Waiting ${waitSec}s cooldown before auto-picking...`);
          setOverlayHint(`Ready in ${waitSec}s...`);
          return;
        }
      }

      analyzeAbortRef.current?.abort();
      const controller = new AbortController();
      analyzeAbortRef.current = controller;

      isAnalyzingRef.current = true;
      setIsAnalyzing(true);
      onStatusChange('processing-question', 'Reading question & solving with AI...');
      setOverlayHint('Capturing & solving...');

      try {
        const apiRes = await analyzePracticeQuestionRequest(
          {
            imageBase64: capture.base64,
            mimeType: capture.mimeType,
          },
          { signal: controller.signal }
        );

        if (!mountedRef.current) return;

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
          onParsedQuestionChange(null);
          // Re-arm detector after a short grace period so aiming/focusing onto a question
          // continues automatically without needing any manual button click.
          autoPickHoldUntilRef.current = Date.now() + 2000;
          detectorRef.current.reset();
          onStatusChange(
            'no-question-in-view',
            'No objective question detected yet — keeping auto-scan active'
          );
          setOverlayHint('Auto-watching for an objective question...');
          return;
        }

        const fingerprint =
          apiRes.fingerprint ||
          computeContentFingerprint(apiRes.data.question, apiRes.data.options);

        // Update parsed question preview for optional Review/Edit
        onParsedQuestionChange({
          rawText: [apiRes.data.question, ...apiRes.data.options].join('\n'),
          normalizedText: apiRes.data.question.toLowerCase(),
          question: apiRes.data.question,
          options: apiRes.data.options,
          confidence: apiRes.data.confidence,
          isValidPracticeQuestion: true,
          isUncertain: apiRes.data.isIncomplete || Boolean(apiRes.data.ambiguity),
          isIncomplete: apiRes.data.isIncomplete,
          uncertaintyReasons: apiRes.data.ambiguity ? [apiRes.data.ambiguity] : [],
          fingerprint,
        });

        const isSameAsLast =
          triggerSource === 'auto-pick' &&
          lastAnsweredFingerprintRef.current === fingerprint;

        const record: PracticeResultRecord = {
          id: createRecordId(),
          fingerprint,
          question: apiRes.data.question,
          options: apiRes.data.options,
          correctOption: apiRes.data.correctOption,
          answer: apiRes.data.answer,
          explanation: apiRes.data.explanation,
          confidence: apiRes.data.confidence,
          ambiguity: apiRes.data.ambiguity,
          isIncomplete: apiRes.data.isIncomplete,
          processingDurationMs: apiRes.durationMs,
          timestamp: new Date().toISOString(),
          savedImageDataUrl: settingsRef.current.retainImagesOnRequest
            ? capture.dataUrl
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
          'Answered — move camera to next question when ready'
        );
        setOverlayHint('Answered · Move to next question');
        onResultReady(record, isSameAsLast ? 'cached' : 'live-ai', saveStatus);
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        if (err instanceof PracticeApiError) {
          updateDiag({ lastApiStatus: `${err.code}${err.status ? ` (${err.status})` : ''}` });
          if (err.code === 'NETWORK_ERROR') {
            onStatusChange('network-error', err.message);
            autoPickHoldUntilRef.current = Date.now() + 3000;
            detectorRef.current.reset();
          } else if (err.code === 'QUOTA_EXCEEDED') {
            onStatusChange('quota-exceeded', err.message);
            autoPickHoldUntilRef.current = Date.now() + 6000;
          } else {
            onStatusChange('error', err.message);
            autoPickHoldUntilRef.current = Date.now() + 2800;
            detectorRef.current.reset();
          }
          onAnalysisError(err.message);
        } else {
          const message = err instanceof Error ? err.message : 'Failed to analyze captured frame.';
          updateDiag({ lastApiStatus: 'ERROR' });
          onStatusChange('error', message);
          onAnalysisError(message);
          autoPickHoldUntilRef.current = Date.now() + 2800;
          detectorRef.current.reset();
        }
        setOverlayHint('Auto-retrying · Hold steady over question');
      } finally {
        isAnalyzingRef.current = false;
        if (mountedRef.current) {
          setIsAnalyzing(false);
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

        const constraints: MediaTrackConstraints = targetDeviceId
          ? {
              deviceId: { exact: targetDeviceId },
              width: { ideal: 1280 },
              height: { ideal: 720 },
            }
          : {
              facingMode: { ideal: targetFacing },
              width: { ideal: 1280 },
              height: { ideal: 720 },
            };

        let acquiredStream: MediaStream | null = null;
        try {
          devLog('camera-getUserMedia-request', { targetFacing, hasDeviceId: Boolean(targetDeviceId) });
          acquiredStream = await navigator.mediaDevices.getUserMedia({
            video: constraints,
            audio: false,
          });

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

          const [track] = acquiredStream.getVideoTracks();
          if (track) {
            track.addEventListener('ended', () => {
              if (!mountedRef.current) return;
              streamRef.current = null;
              setCameraState('interrupted');
              updateDiag({ cameraState: 'interrupted', videoResolution: 'none' });
              setCameraError('Camera stream disconnected or ended by the system.');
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
            'Auto-scanning live — hold steady over a question'
          );
          setOverlayHint('Auto-scanning · Hold steady over question');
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
              'Camera permission denied. Allow camera access in browser settings or upload an image file.';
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

  // Start camera cleanly on mount & release tracks on unmount/background
  useEffect(() => {
    mountedRef.current = true;

    if (autoStartCamera) {
      void startCameraStream();
    } else {
      setCameraState('stopped');
      updateDiag({ cameraState: 'stopped' });
    }

    const handleVisibility = () => {
      if (document.visibilityState === 'hidden' && streamRef.current) {
        stopTracks();
        setCameraState('interrupted');
        updateDiag({ cameraState: 'interrupted' });
        setCameraError('Camera stopped automatically while the tab was hidden.');
        onStatusChange('paused', 'Camera paused in background');
      }
    };

    const handlePageHide = () => {
      stopTracks();
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('pagehide', handlePageHide);

    return () => {
      mountedRef.current = false;
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('pagehide', handlePageHide);
      analyzeAbortRef.current?.abort();
      stopTracks();
      updateDiag({ cameraState: 'stopped' });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Hands-free automatic scene-change & stability loop
  useEffect(() => {
    if (cameraState !== 'active' || autoScanPaused) {
      return;
    }

    const intervalMs = Math.max(250, Math.min(1200, settings.samplingIntervalMs));

    const timer = setInterval(() => {
      const video = videoRef.current;
      if (!video || !isVideoElementReady(video) || isAnalyzingRef.current || autoScanPausedRef.current) {
        return;
      }

      if (Date.now() < autoPickHoldUntilRef.current) {
        return;
      }

      const signature = sampleVideoSignature(video);
      if (!signature) return;

      const evalResult = detectorRef.current.evaluateFrame(signature, isAnalyzingRef.current);

      updateDiag({
        detectorState: evalResult.state,
        lastSceneDelta: Number(evalResult.sceneDelta.toFixed(3)),
      });

      if (evalResult.action === 'skip-blank') {
        setOverlayHint('Lens covered or blank frame');
        return;
      }

      if (evalResult.action === 'wait-motion') {
        if (evalResult.reason === 'scene-changing' || evalResult.reason === 'stabilizing') {
          onStatusChange('stabilizing', 'New question detected — hold steady...');
          setOverlayHint('New question detected · Hold steady');
        } else {
          setOverlayHint('Stabilizing frame...');
        }
        return;
      }

      if (evalResult.action === 'auto-pick') {
        devLog('auto-pick-triggered', {
          reason: evalResult.reason,
          sceneDelta: Number(evalResult.sceneDelta.toFixed(3)),
        });

        try {
          onStatusChange('capturing-frame', 'Auto-capturing question frame...');
          const capture = captureJpegForVision(
            video,
            video.videoWidth,
            video.videoHeight,
            settingsRef.current.imageMaxDimension
          );
          void analyzeCapturedImage(capture, 'auto-pick');
        } catch (err: unknown) {
          devWarn('auto-pick-capture-failed', {
            message: err instanceof Error ? err.message : 'Capture error',
          });
        }
      }
    }, intervalMs);

    return () => clearInterval(timer);
  }, [analyzeCapturedImage, autoScanPaused, cameraState, onStatusChange, settings.samplingIntervalMs, updateDiag]);

  const handleToggleAutoScan = () => {
    setAutoScanPaused((prev) => {
      const next = !prev;
      if (next) {
        onStatusChange('paused', 'Auto-scanning paused (camera still live)');
        setOverlayHint('Auto-scan paused');
      } else {
        detectorRef.current.reset();
        onStatusChange('watching-scene', 'Auto-scanning resumed — watching for question');
        setOverlayHint('Auto-scanning · Hold steady over question');
      }
      return next;
    });
  };

  const handleStopOrStartCamera = () => {
    if (cameraState === 'active') {
      stopTracks();
      detectorRef.current.reset();
      setCameraState('stopped');
      updateDiag({ cameraState: 'stopped', detectorState: 'idle' });
      setCameraError('Camera stopped. Click Start Camera to resume hands-free scanning.');
      onStatusChange('paused', 'Camera stopped');
    } else {
      setAutoScanPaused(false);
      void startCameraStream();
    }
  };

  const handleManualPickNow = () => {
    const video = videoRef.current;
    if (!video || !isVideoElementReady(video) || isAnalyzingRef.current) return;

    const sig = sampleVideoSignature(video);
    if (sig) {
      detectorRef.current.markCaptured(sig);
    }

    try {
      onStatusChange('capturing-frame', 'Capturing current frame...');
      const capture = captureJpegForVision(
        video,
        video.videoWidth,
        video.videoHeight,
        settings.imageMaxDimension
      );
      void analyzeCapturedImage(capture, 'manual');
    } catch (err: unknown) {
      onStatusChange('error', err instanceof Error ? err.message : 'Frame capture failed.');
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
      const capture = await captureImageBlobForVision(file, settings.imageMaxDimension);
      await analyzeCapturedImage(capture, 'upload');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to process selected image.';
      onStatusChange('error', msg);
      onAnalysisError(msg);
    }
  };

  const isLive = cameraState === 'active';

  return (
    <div className="w-full bg-[#171717] overflow-hidden flex flex-col">
      {/* Camera Status Header */}
      <div className="flex items-center justify-between px-4 py-2 bg-white border-b border-[#E5E7EB]">
        <div className="flex items-center gap-2 text-xs font-medium text-[#171717]">
          {isLive ? (
            <Camera className="w-4 h-4 text-[#16A34A]" aria-hidden="true" />
          ) : (
            <CameraOff className="w-4 h-4 text-[#737373]" aria-hidden="true" />
          )}
          <span>
            {cameraState === 'active'
              ? autoScanPaused
                ? 'Camera Live (Paused)'
                : 'Auto-Scan Active · Hands-Free'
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
            stopTracks();
            onExit();
          }}
          className="min-h-[36px] px-2.5 py-1 rounded-lg text-xs font-medium text-[#52525B] hover:text-[#171717] hover:bg-[#F7F8FA] transition-colors"
        >
          Stop &amp; Exit
        </button>
      </div>

      {/* Live Video Viewport (.continuous-scanner-video) */}
      <div className="continuous-scanner-video relative w-full h-[calc(100dvh-16.5rem)] min-h-[380px] md:h-[calc(100dvh-10.5rem)] md:min-h-[540px] bg-[#171717] flex items-center justify-center overflow-hidden">
        <video
          ref={videoRef}
          playsInline
          muted
          autoPlay
          aria-label="Continuous practice scanner live camera preview"
          className={`w-full h-full object-cover bg-[#171717] ${isLive ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}
        />

        {/* Spacious Scanning Frame & Bottom Live Hint */}
        {isLive && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <div className="relative w-[90%] h-[82%] rounded-2xl border border-white/30">
              <div className="absolute -top-0.5 -left-0.5 w-8 h-8 border-t-[3px] border-l-[3px] border-[#6D5DFB] rounded-tl-xl" />
              <div className="absolute -top-0.5 -right-0.5 w-8 h-8 border-t-[3px] border-r-[3px] border-[#6D5DFB] rounded-tr-xl" />
              <div className="absolute -bottom-0.5 -left-0.5 w-8 h-8 border-b-[3px] border-l-[3px] border-[#6D5DFB] rounded-bl-xl" />
              <div className="absolute -bottom-0.5 -right-0.5 w-8 h-8 border-b-[3px] border-r-[3px] border-[#6D5DFB] rounded-br-xl" />
            </div>

            <div className="absolute bottom-3 left-1/2 -translate-x-1/2 max-w-[92%] truncate px-3 py-1 rounded-lg bg-[#171717]/80 text-white text-[11px] font-medium backdrop-blur-sm">
              {overlayHint}
            </div>
          </div>
        )}

        {/* Camera Permission / Unavailable / Stopped Fallback */}
        {!isLive && (
          <div className="absolute inset-0 flex items-center justify-center p-5 bg-[#F7F8FA]">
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
                          ? 'Camera Disconnected'
                          : cameraState === 'in-use'
                            ? 'Camera In Use'
                            : 'Camera Unavailable'}
                </h2>
                <p className="text-xs text-[#52525B] leading-relaxed">
                  {cameraState === 'starting'
                    ? 'Accept the browser permission prompt to start hands-free automatic scanning.'
                    : cameraError}
                </p>
              </div>

              <div className="flex flex-col sm:flex-row gap-2">
                {cameraState !== 'starting' && cameraState !== 'unsupported' && (
                  <button
                    type="button"
                    onClick={() => void startCameraStream()}
                    className="flex-1 min-h-[42px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-[#6D5DFB] hover:bg-[#5B4CE6] text-white text-xs font-medium transition-colors whitespace-nowrap"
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
                  className="flex-1 min-h-[42px] inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl border border-[#E5E7EB] bg-white hover:bg-[#F7F8FA] text-[#171717] text-xs font-medium transition-colors whitespace-nowrap"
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

      {/* Compact Hands-Free Control Strip */}
      <div className="flex items-center justify-between gap-1.5 sm:gap-2 px-3 sm:px-4 py-2.5 bg-white border-t border-[#E5E7EB]">
        <div className="flex items-center gap-1.5 sm:gap-2">
          <button
            type="button"
            onClick={handleToggleAutoScan}
            disabled={!isLive}
            className="min-h-[42px] sm:min-h-[44px] inline-flex items-center justify-center gap-1.5 px-3 sm:px-4 py-2 rounded-xl bg-[#6D5DFB] hover:bg-[#5B4CE6] disabled:opacity-45 text-white text-xs sm:text-sm font-medium transition-colors whitespace-nowrap"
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
            className="min-h-[42px] sm:min-h-[44px] inline-flex items-center justify-center gap-1.5 px-2.5 sm:px-3.5 py-2 rounded-xl border border-[#E5E7EB] bg-white hover:bg-[#F7F8FA] disabled:opacity-45 text-[#171717] text-xs sm:text-sm font-medium transition-colors whitespace-nowrap"
          >
            {isLive ? (
              <>
                <Square className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                <span>Stop Camera</span>
              </>
            ) : (
              <>
                <Camera className="w-4 h-4" aria-hidden="true" />
                <span>Start Camera</span>
              </>
            )}
          </button>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2">
          <button
            type="button"
            onClick={handleManualPickNow}
            disabled={!isLive || isAnalyzing}
            aria-label="Pick current frame immediately"
            title="Pick current frame immediately"
            className="min-w-[40px] min-h-[42px] sm:min-h-[44px] inline-flex items-center justify-center gap-1.5 px-2.5 sm:px-3 rounded-xl border border-[#E5E7EB] bg-white hover:bg-[#F7F8FA] disabled:opacity-45 text-[#171717] text-xs font-medium transition-colors whitespace-nowrap"
          >
            <ScanLine className="w-4 h-4" aria-hidden="true" />
            <span className="hidden sm:inline">Pick Now</span>
          </button>

          <button
            type="button"
            onClick={() => void handleSwitchCamera()}
            disabled={!isLive}
            aria-label="Switch camera"
            title="Switch camera"
            className="min-w-[40px] min-h-[42px] sm:min-h-[44px] inline-flex items-center justify-center px-2.5 sm:px-3 rounded-xl border border-[#E5E7EB] bg-white hover:bg-[#F7F8FA] disabled:opacity-45 text-[#171717] text-xs font-medium transition-colors whitespace-nowrap"
          >
            <SwitchCamera className="w-4 h-4" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            aria-label="Upload image file"
            title="Upload image file"
            className="min-w-[40px] min-h-[42px] sm:min-h-[44px] inline-flex items-center justify-center gap-1.5 px-2.5 sm:px-3 rounded-xl border border-[#E5E7EB] bg-white hover:bg-[#F7F8FA] text-[#171717] text-xs font-medium transition-colors whitespace-nowrap"
          >
            <Upload className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );
}
