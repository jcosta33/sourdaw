import { RECORDING_RING_CONTROL_BYTES } from '#/infra/audioWorklet/recordingRingLayout';
import { createHmrPersistentState } from '#/utils/HMR/createHmrPersistentState';

// 2^19 floats = 524 288 samples ~= 10.9 s @ 48 kHz.
// The OPFS worker drains every 50 ms (~2 400 samples) so the ring stays nearly
// empty under normal conditions. The extra headroom covers transient stalls.
const RING_FLOATS = 524_288;

export const SAB_BYTES = RECORDING_RING_CONTROL_BYTES + RING_FLOATS * Float32Array.BYTES_PER_ELEMENT;

export const STOP_FLUSH_TIMEOUT_MS = 5_000;

export type RecordingPartialReason =
    'storage-write-failed' | 'ring-overrun' | 'worker-crash' | 'worker-error' | 'flush-timeout';

export type RecordingResult =
    | { kind: 'completed'; buffer: AudioBuffer; sampleZeroContextFrame: number; sampleRate: number }
    | {
          kind: 'partial';
          buffer: AudioBuffer;
          sampleZeroContextFrame: number | null;
          sampleRate: number;
          frameCount: number;
          reason: RecordingPartialReason;
          detail?: string;
          finalizeTempFile: (outcome: 'committed' | 'preserve-for-recovery') => Promise<void>;
      }
    | {
          kind: 'failed';
          reason:
              | 'worker-error'
              | 'worker-crash'
              | 'flush-timeout'
              | 'empty-wav'
              | 'invalid-capture-metadata'
              | 'pcm-read-failed';
      };

export type RecordingTerminalCallback = (result: RecordingResult) => void;

export type RecordingSession = {
    trackId: string;
    mediaStream: MediaStream | null;
    sourceNode: MediaStreamAudioSourceNode | null;
    recordingNode: AudioWorkletNode | null;
    recordingWorker: Worker | null;
    captureSampleRate: number;
    channelCount: 1 | 2;
    status: 'starting' | 'recording' | 'stopping';
    onTerminal: RecordingTerminalCallback | null;
    stopFlushTimer: ReturnType<typeof setTimeout> | null;
    producerStopFrameCount: number | null;
    settlingPartial?: boolean;
    onFlushTimeout?: () => void;
    manualStop?: {
        context: AudioContext;
        hasBrowserClock: () => boolean;
        requestedFrame?: number;
        prefix?: { frameCount: number; sampleZeroContextFrame: number | null };
    };
    /** OPFS entry the worker drains into. Minted on the main thread so
     * settlement can remove it whatever the outcome; null once removal has
     * been claimed. */
    tempFile: string | null;
    /** Releases the exclusive Web Lock guarding this take once temp-file removal settles. */
    releaseTakeLock?: (() => Promise<void>) | null;
};

export type RecordingStopWaiter = {
    resolve: () => void;
    trackIds: ReadonlySet<string>;
};

export type PreparedRecordingStatus = 'preparing' | 'ready' | 'armed' | 'cancelled' | 'failed';

export type PreparedRecordingSession = {
    trackId: string;
    inputKey: string;
    status: PreparedRecordingStatus;
    mediaStream: MediaStream | null;
    sourceNode: MediaStreamAudioSourceNode | null;
    recordingNode: AudioWorkletNode | null;
    recordingWorker: Worker | null;
    sab: SharedArrayBuffer | null;
    control: Int32Array | null;
    captureSampleRate: number;
    channelCount: 1 | 2;
    takeId: string | null;
    tempFile: string | null;
    releaseTakeLock: (() => Promise<void>) | null;
    armedStartFrame: number | null;
    workerReady: boolean;
    graphReadyPromise: Promise<PreparedRecordingSession | null>;
    readyPromise: Promise<PreparedRecordingSession | null>;
    error: Error | null;
    claimed?: boolean;
    claimedStartGeneration?: number;
    handedOff?: boolean;
    resolveGraphReady?: (session: PreparedRecordingSession | null) => void;
    resolveReady?: (session: PreparedRecordingSession | null) => void;
};

export const activeSessions = createHmrPersistentState<Map<string, RecordingSession>>(
    'audioRecorder.activeSessions',
    () => new Map()
);

export const preparedSessions = createHmrPersistentState<Map<string, PreparedRecordingSession>>(
    'audioRecorder.preparedSessions',
    () => new Map()
);

// An in-flight browser read can outlive cancellation or a hot reload.
export const recordingTempFilesBeingRead = createHmrPersistentState<Set<string>>(
    'audioRecorder.tempFilesBeingRead',
    () => new Set()
);

export const sharedStreamState = createHmrPersistentState<{
    /** One cached stream per requested input key — distinct devices never share a stream (#3773). */
    streams: Map<string, MediaStream>;
    pendingRequests: Map<string, Promise<MediaStream>>;
    streamUsage: Map<MediaStream, number>;
}>(
    // v3: the single-slot cache became per-input maps when recording started
    // honoring the track's input selection; a dev session holding the v2
    // object would come back without them and share the wrong microphone.
    'audioRecorder.sharedStreamState.v3',
    () => ({
        streams: new Map(),
        pendingRequests: new Map(),
        streamUsage: new Map(),
    })
);

export const recordingLifecycleState = createHmrPersistentState<{
    startGeneration: number;
    stopWaiters: Set<RecordingStopWaiter>;
}>('audioRecorder.lifecycle', () => ({
    startGeneration: 0,
    stopWaiters: new Set(),
}));
