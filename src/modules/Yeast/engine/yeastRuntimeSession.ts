import { createHmrPersistentState } from '#/utils/HMR/createHmrPersistentState';

import type { YeastNotesOffPayload } from '../events/YeastNotesOffPayload';
import type { YeastProcessorProjection, YeastRuntimeStatus } from '../models/YeastProcessorProjection';
import type { YeastPreviewBinding } from './yeastPreviewTap';
import type { YeastWorkerResult } from './YeastWorkerClient';

type ActiveOutputNote = {
    generation: number;
    trackId: string;
    channel: number;
    note: number;
    voiceCount: number;
};

type PendingAllNotesOff = {
    context: BaseAudioContext;
    generation: number;
    nowSamples: number;
};

type YeastRuntimeSession = {
    version: number;
    context: BaseAudioContext | null;
    node: YeastWorkerResult | null;
    nodePromise: Promise<YeastWorkerResult | null> | null;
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

const YEAST_RUNTIME_SESSION_VERSION = 10;

const yeastRuntimeSession = createHmrPersistentState<YeastRuntimeSession>('yeast.runtime', () => ({
    version: YEAST_RUNTIME_SESSION_VERSION,
    context: null,
    node: null,
    nodePromise: null,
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
}));

if (!Number.isSafeInteger(yeastRuntimeSession.discontinuityEpoch) || yeastRuntimeSession.discontinuityEpoch < 0) {
    yeastRuntimeSession.discontinuityEpoch = 0;
}
if (!(yeastRuntimeSession.previewBindings instanceof Map)) {
    yeastRuntimeSession.previewBindings = new Map();
}

function isLiveRuntime(node: YeastWorkerResult, generation: number): boolean {
    return yeastRuntimeSession.node === node && yeastRuntimeSession.generation === generation;
}

export {
    isLiveRuntime,
    YEAST_RUNTIME_SESSION_VERSION,
    yeastRuntimeSession,
    type ActiveOutputNote,
    type PendingAllNotesOff,
    type YeastRuntimeSession,
};
