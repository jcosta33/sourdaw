import { sameYeastProcessorTopology } from '../models/YeastProcessorProjection';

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

type PreparedWorker = {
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

export type ActiveOutputNote = {
    generation: number;
    trackId: string;
    channel: number;
    note: number;
    voiceCount: number;
    noteInstanceId?: string;
};

type PendingAllNotesOff = {
    context: BaseAudioContext;
    generation: number;
    nowSamples: number;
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

function cloneProjection(projection: readonly YeastProcessorProjectionItem[]): YeastProcessorProjection {
    return projection.map((processor) => ({
        ...processor,
        params: structuredClone(processor.params),
    }));
}

type ProjectionState = Pick<
    YeastRuntimeSession,
    'projection' | 'projectionRevision' | 'appliedProjection' | 'appliedProjectionRevision'
>;

export type InitialYeastProjection = {
    context: BaseAudioContext;
    generation: number;
    preparedRaw: YeastWorkerResult | undefined;
    initializationCurrent: (() => boolean) | undefined;
    initializationProjection: ProjectionRecord | undefined;
};

export type ProjectionRecord = {
    projection: YeastProcessorProjection;
    revision: number;
};

function projectionsEqual(
    current: readonly YeastProcessorProjectionItem[],
    next: readonly YeastProcessorProjectionItem[]
): boolean {
    if (current.length !== next.length) {
        return false;
    }
    for (let index = 0; index < current.length; index++) {
        const currentProcessor = current[index];
        const nextProcessor = next[index];
        if (!currentProcessor || !nextProcessor) {
            throw new TypeError('Yeast projection contains a missing processor');
        }
        if (
            currentProcessor.id !== nextProcessor.id ||
            currentProcessor.type !== nextProcessor.type ||
            currentProcessor.bypassed !== nextProcessor.bypassed
        ) {
            return false;
        }

        const currentParams = currentProcessor.params;
        const nextParams = nextProcessor.params;
        const currentParamNames = Object.keys(currentParams);
        const nextParamNames = Object.keys(nextParams);
        if (currentParamNames.length !== nextParamNames.length) {
            return false;
        }
        for (const name of currentParamNames) {
            if (currentParams[name] !== nextParams[name]) {
                return false;
            }
        }
    }
    return true;
}

export function recordProjection(
    session: ProjectionState,
    projection: readonly YeastProcessorProjectionItem[]
): ProjectionRecord {
    if (projectionsEqual(session.projection, projection)) {
        return { projection: session.projection, revision: session.projectionRevision };
    }

    const nextProjection = cloneProjection(projection);
    session.projection = nextProjection;
    session.projectionRevision += 1;
    return { projection: nextProjection, revision: session.projectionRevision };
}

export function markProjectionApplied(session: ProjectionState, record: ProjectionRecord): void {
    session.appliedProjectionRevision = record.revision;
    session.appliedProjection = record.projection;
}

export function clearAppliedProjection(session: ProjectionState): void {
    session.appliedProjectionRevision = 0;
    session.appliedProjection = null;
}

/**
 * Whether the worker already runs the rack topology `projection` names, by the
 * worker rack's own rule (`MidiRack.topologyMatches`: ids, types, bypass states
 * and order), so a delivery that passes it can at most change parameters and
 * never settles another rack.
 */
export function workerHoldsProcessorsOf(
    session: ProjectionState,
    projection: readonly YeastProcessorProjectionItem[]
): boolean {
    const held = session.appliedProjection;
    return held !== null && sameYeastProcessorTopology(held, projection);
}
