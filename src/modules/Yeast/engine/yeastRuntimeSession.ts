import { createHmrPersistentState } from '#/utils/HMR/createHmrPersistentState';

import type { YeastNotesOffPayload } from '../events/YeastNotesOffPayload';
import type { MidiEvent, TransportInfo } from '../models/MidiEvent';
import type {
    YeastProcessorProjection,
    YeastProcessorProjectionItem,
    YeastRuntimeStatus,
} from '../models/YeastProcessorProjection';
import type { YeastPreviewBinding } from './yeastPreviewTap';
import type { YeastWorkerResult } from './YeastWorkerClient';

export type BrowserPlayStartup = {
    isCurrent: () => boolean;
    claimColdStart: () => boolean;
    allowExtendedStartup: boolean;
};

export type PreparedWorker = {
    context: BaseAudioContext;
    generation: number;
    owner: BrowserPlayStartup;
    controller: AbortController;
    raw: YeastWorkerResult | null;
};

export type ProcessYeastRuntimeBlockInput = {
    context: BaseAudioContext;
    rackId?: string;
    routeId?: string;
    trackId: string;
    events: readonly MidiEvent[];
    blockStartSamples: number;
    blockEndSamples: number;
    transport: TransportInfo;
    preserveInputTrackIds?: boolean;
    browserPlayStartup?: BrowserPlayStartup;
};

export type ProcessYeastRuntimeTransactionInput = ProcessYeastRuntimeBlockInput & {
    projection: readonly YeastProcessorProjectionItem[];
    /**
     * Skip the transaction, returning `null`, unless the worker already holds
     * the rack topology of `projection` (same processor ids, types and bypass
     * states, in order): the worker runs one rack, so installing another
     * settles the rack it runs and loses that rack's processor state. A change
     * of parameters alone keeps the topology, so it still delivers.
     */
    onlyWhileProjectionCurrent?: boolean;
};

export type ActiveOutputNote = {
    generation: number;
    trackId: string;
    channel: number;
    note: number;
    voiceCount: number;
    noteInstanceId?: string;
};

export type PendingAllNotesOff = {
    context: BaseAudioContext;
    generation: number;
    nowSamples: number;
};

export type YeastRuntimeSession = {
    version: number;
    context: BaseAudioContext | null;
    node: YeastWorkerResult | null;
    nodePromise: Promise<YeastWorkerResult | null> | null;
    preparedWorker: PreparedWorker | null;
    startupController: AbortController | null;
    projection: YeastProcessorProjection;
    /** The projection the worker last accepted, or `null` while it holds none. */
    appliedProjection: YeastProcessorProjection | null;
    processTail: Promise<void>;
    generation: number;
    /** Semantic preview identity, independent of async request cancellation. */
    discontinuityEpoch: number;
    /** Last scheduler-owned semantic epoch folded into discontinuityEpoch. */
    sourceDiscontinuityEpoch: number | undefined;
    projectionRevision: number;
    appliedProjectionRevision: number;
    status: YeastRuntimeStatus;
    error: string | undefined;
    onNotesOff: ((notesOff: YeastNotesOffPayload[]) => void) | null;
    pendingNotesOff: YeastNotesOffPayload[];
    onOutputPanic: (() => void) | null;
    pendingOutputPanic: boolean;
    pendingAllNotesOff: PendingAllNotesOff | null;
    activeOutputNotes: Map<string, ActiveOutputNote>;
    activeOutputVoiceCount: number;
    previewBindings: Map<string, YeastPreviewBinding>;
};

export function createYeastRuntimeSession(version: number): YeastRuntimeSession {
    return {
        version,
        context: null,
        node: null,
        nodePromise: null,
        preparedWorker: null,
        startupController: null,
        projection: [],
        appliedProjection: null,
        processTail: Promise.resolve(),
        generation: 0,
        discontinuityEpoch: 0,
        sourceDiscontinuityEpoch: undefined,
        projectionRevision: 0,
        appliedProjectionRevision: 0,
        status: 'uninitialized',
        error: undefined,
        onNotesOff: null,
        pendingNotesOff: [],
        onOutputPanic: null,
        pendingOutputPanic: false,
        pendingAllNotesOff: null,
        activeOutputNotes: new Map(),
        activeOutputVoiceCount: 0,
        previewBindings: new Map(),
    };
}

const YEAST_RUNTIME_SESSION_VERSION = 10;

const yeastRuntimeSession = createHmrPersistentState<YeastRuntimeSession>('yeast.runtime', () =>
    createYeastRuntimeSession(YEAST_RUNTIME_SESSION_VERSION)
);

if (!Number.isSafeInteger(yeastRuntimeSession.discontinuityEpoch) || yeastRuntimeSession.discontinuityEpoch < 0) {
    yeastRuntimeSession.discontinuityEpoch = 0;
}
if (!(yeastRuntimeSession.previewBindings instanceof Map)) {
    yeastRuntimeSession.previewBindings = new Map();
}
yeastRuntimeSession.preparedWorker ??= null;
yeastRuntimeSession.startupController ??= null;

function isLiveRuntime(node: YeastWorkerResult, generation: number): boolean {
    return yeastRuntimeSession.node === node && yeastRuntimeSession.generation === generation;
}

export { isLiveRuntime, YEAST_RUNTIME_SESSION_VERSION, yeastRuntimeSession };
