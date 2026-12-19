import { logger } from '#/infra/logger/appLogger';
import { createHmrPersistentState } from '#/utils/HMR/createHmrPersistentState';

import { sameYeastProcessorTopology } from '../models/YeastProcessorProjection';

import { yeastPreviewTap, type YeastPreviewBinding } from './yeastPreviewTap';
import { createYeastWorker, type YeastWorkerResult } from './YeastWorkerClient';

import type { YeastNotesOffPayload } from '../events/YeastNotesOffPayload';
import type { MidiEvent, TransportInfo } from '../models/MidiEvent';
import type { YeastProcessorCommand } from '../models/YeastProcessorCommand';
import type {
    YeastProcessorProjection,
    YeastProcessorProjectionItem,
    YeastRuntimeStatus,
} from '../models/YeastProcessorProjection';

type BrowserPlayStartup = {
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

type ProcessYeastRuntimeBlockInput = {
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

type ProcessYeastRuntimeTransactionInput = ProcessYeastRuntimeBlockInput & {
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

type YeastRuntimeSession = {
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

// Browser playback can spend one bounded pre-roll on a cold Worker handshake.
const BROWSER_PLAY_STARTUP_TIMEOUT_MS = 250;
const MAX_ACTIVE_OUTPUT_VOICES = 4096;
const YEAST_RUNTIME_SESSION_VERSION = 11;

const session = createHmrPersistentState<YeastRuntimeSession>('yeast.runtime', () => ({
    version: YEAST_RUNTIME_SESSION_VERSION,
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
}));

if (!Number.isSafeInteger(session.discontinuityEpoch) || session.discontinuityEpoch < 0) {
    session.discontinuityEpoch = 0;
}
if (!(session.previewBindings instanceof Map)) {
    session.previewBindings = new Map();
}

// Retained pre-v9 sessions either use the pitch-only host note-off contract,
// predate the preview sidecar listener, or deliver preview inline with scheduler
// replies. A same-version HMR evaluation also owns fresh listener closures, so
// revoke any retained Worker generation instead of leaving it bound to the old
// module's preview tap.
const retainedRuntimeNeedsRebind =
    session.version === YEAST_RUNTIME_SESSION_VERSION &&
    (session.node !== null || session.nodePromise !== null || session.preparedWorker != null);
if (session.version !== YEAST_RUNTIME_SESSION_VERSION || retainedRuntimeNeedsRebind) {
    retirePreparedWorker();
    retireOrdinaryStartup();
    const staleNode = session.node;
    const retainedRuntimeMayOwnOutput = session.context !== null || session.nodePromise !== null || staleNode !== null;
    const pendingNotesOff = collectActiveOutputNotes(session.generation);
    const hadActiveOutputNotes = pendingNotesOff.length > 0;
    advanceRuntimeDiscontinuityEpoch();
    retirePreviewBindings(staleNode);
    session.version = YEAST_RUNTIME_SESSION_VERSION;
    session.generation =
        Number.isSafeInteger(session.generation) && session.generation < Number.MAX_SAFE_INTEGER
            ? session.generation + 1
            : 1;
    session.context = null;
    session.node = null;
    session.nodePromise = null;
    session.preparedWorker = null;
    session.startupController = null;
    session.processTail = Promise.resolve();
    session.projectionRevision = 0;
    clearAppliedProjection();
    session.status = 'uninitialized';
    session.error = undefined;
    session.onNotesOff = null;
    session.pendingNotesOff = pendingNotesOff;
    session.onOutputPanic = null;
    session.pendingOutputPanic = retainedRuntimeMayOwnOutput || hadActiveOutputNotes;
    session.pendingAllNotesOff = null;
    session.activeOutputNotes = new Map();
    session.activeOutputVoiceCount = 0;
    if (staleNode) {
        try {
            staleNode.destroy();
        } catch (error: unknown) {
            logger.warn('[Yeast] Stale HMR runtime destroy failed:', error);
        }
    }
}

function cloneProjection(projection: readonly YeastProcessorProjectionItem[]): YeastProcessorProjection {
    return projection.map((processor) => ({
        ...processor,
        params: { ...processor.params },
    }));
}

type ProjectionRecord = {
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
        const currentProcessor = current[index]!;
        const nextProcessor = next[index]!;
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

function recordProjection(projection: readonly YeastProcessorProjectionItem[]): ProjectionRecord {
    if (projectionsEqual(session.projection, projection)) {
        return { projection: session.projection, revision: session.projectionRevision };
    }

    const nextProjection = cloneProjection(projection);
    session.projection = nextProjection;
    session.projectionRevision += 1;
    return { projection: nextProjection, revision: session.projectionRevision };
}

function markProjectionApplied(record: ProjectionRecord): void {
    session.appliedProjectionRevision = record.revision;
    session.appliedProjection = record.projection;
}

function clearAppliedProjection(): void {
    session.appliedProjectionRevision = 0;
    session.appliedProjection = null;
}

/**
 * Whether the worker already runs the rack topology `projection` names, by the
 * worker rack's own rule (`MidiRack.topologyMatches`: ids, types, bypass states
 * and order), so a delivery that passes it can at most change parameters and
 * never settles another rack.
 */
function workerHoldsProcessorsOf(projection: readonly YeastProcessorProjectionItem[]): boolean {
    const held = session.appliedProjection;
    return held !== null && sameYeastProcessorTopology(held, projection);
}

function isLiveRuntime(node: YeastWorkerResult, generation: number): boolean {
    return session.node === node && session.generation === generation;
}

function advanceRuntimeDiscontinuityEpoch(): number {
    session.discontinuityEpoch =
        Number.isSafeInteger(session.discontinuityEpoch) && session.discontinuityEpoch < Number.MAX_SAFE_INTEGER
            ? session.discontinuityEpoch + 1
            : 1;
    return session.discontinuityEpoch;
}

function previewBindingKey(binding: Pick<YeastPreviewBinding, 'rackId' | 'routeId' | 'trackId'>): string {
    return `${binding.rackId}\u0000${binding.routeId}\u0000${binding.trackId}`;
}

function rememberPreviewBinding(binding: YeastPreviewBinding): void {
    session.previewBindings.set(previewBindingKey(binding), binding);
}

function forgetPreviewBinding(binding: YeastPreviewBinding): void {
    const key = previewBindingKey(binding);
    if (session.previewBindings.get(key)?.captureEpoch === binding.captureEpoch) {
        session.previewBindings.delete(key);
    }
}

function releasePreviewBindings(bindings: readonly YeastPreviewBinding[], node = session.node): void {
    for (const binding of bindings) {
        forgetPreviewBinding(binding);
        if (!node) {
            continue;
        }
        try {
            node.releasePreview(binding);
        } catch (error: unknown) {
            logger.warn('[Yeast] Preview binding release failed:', error);
        }
    }
}

function retirePreviewBindings(node = session.node): void {
    const bindings = new Map<string, YeastPreviewBinding>();
    for (const binding of session.previewBindings.values()) {
        bindings.set(`${previewBindingKey(binding)}\u0000${binding.captureEpoch}`, binding);
    }
    for (const binding of yeastPreviewTap.resetAll()) {
        bindings.set(`${previewBindingKey(binding)}\u0000${binding.captureEpoch}`, binding);
    }
    session.previewBindings.clear();
    releasePreviewBindings([...bindings.values()], node);
}

// Normalize before taking a preview capture: a new source epoch retires the previous bindings.
function transportForRuntime(transport: TransportInfo): TransportInfo {
    if (
        transport.discontinuityEpoch !== undefined &&
        transport.discontinuityEpoch !== session.sourceDiscontinuityEpoch
    ) {
        session.sourceDiscontinuityEpoch = transport.discontinuityEpoch;
        retirePreviewBindings();
        advanceRuntimeDiscontinuityEpoch();
    }
    return { ...transport, discontinuityEpoch: session.discontinuityEpoch };
}

export function releaseYeastRuntimePreview(binding: YeastPreviewBinding): void {
    releasePreviewBindings([binding]);
}

export function resetYeastRuntimePreview(
    scope: Readonly<{ rackId: string; routeId: string; trackId: string }>
): number | null {
    const binding = yeastPreviewTap.reset(scope);
    if (!binding) {
        return null;
    }
    releaseYeastRuntimePreview(binding);
    return yeastPreviewTap.getCaptureState(scope).captureEpoch;
}

function activeOutputNoteKey(trackId: string, channel: number, note: number): string {
    return `${trackId}\u0000${channel}\u0000${note}`;
}

function emitNotesOff(notesOff: YeastNotesOffPayload[]): void {
    if (notesOff.length === 0) {
        return;
    }
    const handler = session.onNotesOff;
    if (!handler) {
        session.pendingNotesOff.push(...notesOff);
        return;
    }
    try {
        handler(notesOff);
    } catch (error: unknown) {
        logger.warn('[Yeast] Host note-off settlement failed:', error);
    }
}

function flushPendingNotesOff(): void {
    const handler = session.onNotesOff;
    if (!handler || session.pendingNotesOff.length === 0) {
        return;
    }
    const pendingNotesOff = session.pendingNotesOff;
    session.pendingNotesOff = [];
    try {
        handler(pendingNotesOff);
    } catch (error: unknown) {
        logger.warn('[Yeast] Deferred host note-off settlement failed:', error);
    }
}

function resolveActiveOutputVoiceCount(voiceCount: number): number {
    if (!Number.isSafeInteger(voiceCount) || voiceCount < 1) {
        return 1;
    }
    return Math.min(voiceCount, MAX_ACTIVE_OUTPUT_VOICES);
}

function collectActiveOutputNotes(generation: number): YeastNotesOffPayload[] {
    const activeOutputNotes = session.activeOutputNotes;
    if (!(activeOutputNotes instanceof Map) || activeOutputNotes.size === 0) {
        session.activeOutputNotes = new Map();
        session.activeOutputVoiceCount = 0;
        return [];
    }

    const notesByTrack = new Map<string, Array<{ channel: number; note: number }>>();
    for (const activeNote of activeOutputNotes.values()) {
        if (activeNote.generation !== generation) {
            continue;
        }
        const notes = notesByTrack.get(activeNote.trackId) ?? [];
        const voiceCount = resolveActiveOutputVoiceCount(activeNote.voiceCount);
        for (let voice = 0; voice < voiceCount; voice++) {
            notes.push({ channel: activeNote.channel, note: activeNote.note });
        }
        notesByTrack.set(activeNote.trackId, notes);
    }
    session.activeOutputNotes = new Map();
    session.activeOutputVoiceCount = 0;
    return [...notesByTrack].map(([trackId, noteOffs]) => ({ trackId, noteOffs }));
}

function settleActiveOutputNotes(generation: number): boolean {
    const notesOff = collectActiveOutputNotes(generation);
    emitNotesOff(notesOff);
    return notesOff.length > 0;
}

function flushPendingOutputPanic(): void {
    if (!session.pendingOutputPanic || !session.onOutputPanic) {
        return;
    }
    const onOutputPanic = session.onOutputPanic;
    session.pendingOutputPanic = false;
    try {
        onOutputPanic();
    } catch (error: unknown) {
        logger.warn('[Yeast] Host output panic failed:', error);
    }
}

function requestOutputPanic(): void {
    session.pendingOutputPanic = true;
    flushPendingOutputPanic();
}

function settleRuntimeOutputNotes(generation: number): void {
    if (settleActiveOutputNotes(generation)) {
        requestOutputPanic();
    }
}

function recordAcceptedOutputNotes(events: readonly MidiEvent[], generation: number, fallbackTrackId: string): void {
    if (session.generation !== generation) {
        return;
    }
    for (const event of events) {
        if (event.kind.type !== 'noteOn' && event.kind.type !== 'noteOff') {
            continue;
        }
        const trackId = event.trackId ?? fallbackTrackId;
        const key = activeOutputNoteKey(trackId, event.kind.channel, event.kind.note);
        if (event.kind.type === 'noteOn' && event.kind.velocity > 0) {
            if (session.activeOutputVoiceCount >= MAX_ACTIVE_OUTPUT_VOICES) {
                throw new Error(`Yeast active output voice capacity exceeded (${MAX_ACTIVE_OUTPUT_VOICES})`);
            }
            const activeNote = session.activeOutputNotes.get(key);
            if (activeNote?.generation === generation) {
                activeNote.voiceCount += 1;
            } else {
                session.activeOutputNotes.set(key, {
                    generation,
                    trackId,
                    channel: event.kind.channel,
                    note: event.kind.note,
                    voiceCount: 1,
                });
            }
            session.activeOutputVoiceCount += 1;
        } else {
            const activeNote = session.activeOutputNotes.get(key);
            if (activeNote?.generation === generation) {
                activeNote.voiceCount -= 1;
                session.activeOutputVoiceCount = Math.max(0, session.activeOutputVoiceCount - 1);
                if (activeNote.voiceCount === 0) {
                    session.activeOutputNotes.delete(key);
                }
            }
        }
    }
}

function recordWorkerNotesOff(notesOff: readonly YeastNotesOffPayload[], generation: number): void {
    if (session.generation !== generation) {
        return;
    }
    for (const payload of notesOff) {
        for (const noteOff of payload.noteOffs) {
            const key = activeOutputNoteKey(payload.trackId, noteOff.channel, noteOff.note);
            const activeNote = session.activeOutputNotes.get(key);
            if (activeNote?.generation === generation) {
                activeNote.voiceCount -= 1;
                session.activeOutputVoiceCount = Math.max(0, session.activeOutputVoiceCount - 1);
                if (activeNote.voiceCount === 0) {
                    session.activeOutputNotes.delete(key);
                }
            }
        }
    }
}

function retireOrdinaryStartup(): void {
    const controller = session.startupController;
    session.startupController = null;
    controller?.abort();
}

function retirePreparedWorker(): void {
    const stage = session.preparedWorker;
    if (!stage) return;
    session.preparedWorker = null;
    stage.controller.abort();
    try {
        stage.raw?.destroy();
    } catch (error: unknown) {
        logger.warn('[Yeast] Prepared Worker destroy failed:', error);
    }
    if (
        session.generation === stage.generation &&
        session.context === stage.context &&
        session.status === 'initializing'
    ) {
        session.status = 'uninitialized';
        session.error = undefined;
    }
}

function prepareRuntimeContext(context: BaseAudioContext): void {
    if (session.context !== null && session.context !== context) {
        retirePreparedWorker();
        retireOrdinaryStartup();
        const previousNode = session.node;
        if (previousNode) {
            invalidateCurrentRuntime(previousNode);
        } else {
            settleRuntimeOutputNotes(session.generation);
            retirePreviewBindings(null);
            advanceRuntimeDiscontinuityEpoch();
            session.generation += 1;
            session.processTail = Promise.resolve();
            clearAppliedProjection();
        }
        session.pendingAllNotesOff = null;
        destroyCurrentNode();
        session.nodePromise = null;
        session.status = 'uninitialized';
        session.error = undefined;
    }

    session.context = context;
}

function enqueueRuntimeOperation<TValue>(operation: () => Promise<TValue>): Promise<TValue> {
    const next = session.processTail.then(operation, operation);
    session.processTail = next.then(
        () => undefined,
        () => undefined
    );
    return next;
}

function setRuntimeUnavailable(error: unknown): void {
    session.status = 'unavailable';
    session.error = error instanceof Error ? error.message : String(error);
}

function destroyCurrentNode(): void {
    const node = session.node;
    session.node = null;
    if (node) {
        try {
            node.destroy();
        } catch (error: unknown) {
            logger.warn('[Yeast] Worker runtime destroy failed:', error);
        }
    }
}

function invalidateCurrentRuntime(node: YeastWorkerResult): boolean {
    if (session.node !== node) {
        return false;
    }
    retirePreparedWorker();
    retireOrdinaryStartup();
    settleRuntimeOutputNotes(session.generation);
    retirePreviewBindings(node);
    advanceRuntimeDiscontinuityEpoch();
    session.generation += 1;
    destroyCurrentNode();
    session.nodePromise = null;
    session.processTail = Promise.resolve();
    clearAppliedProjection();
    session.pendingAllNotesOff = null;
    return true;
}

function retireStalePreparedNode(
    node: YeastWorkerResult,
    preparedRaw: YeastWorkerResult | undefined,
    generation: number
): void {
    if (node === preparedRaw && isLiveRuntime(node, generation)) {
        invalidateCurrentRuntime(node);
        session.status = 'uninitialized';
        session.error = undefined;
    }
}

function failCurrentRuntime(node: YeastWorkerResult, error: unknown): void {
    if (session.node !== node) {
        return;
    }
    invalidateCurrentRuntime(node);
    setRuntimeUnavailable(error);
}

async function trySendAllNotesOff(node: YeastWorkerResult, nowSamples: number, generation: number): Promise<boolean> {
    try {
        await node.allNotesOff(nowSamples);
        if (!isLiveRuntime(node, generation)) {
            return false;
        }
        return true;
    } catch (error: unknown) {
        if (isLiveRuntime(node, generation)) {
            failCurrentRuntime(node, error);
        }
        return false;
    }
}

export async function applyYeastRuntimeProjection(projection: readonly YeastProcessorProjectionItem[]): Promise<void> {
    const record = recordProjection(projection);
    const initialNode = session.node;
    const initialGeneration = session.generation;
    const initialization = session.nodePromise;
    await enqueueRuntimeOperation(async () => {
        if (session.generation !== initialGeneration) {
            throw new Error('Yeast Worker projection generation changed');
        }

        let node = initialNode;
        if (initialization) {
            await initialization;
            if (session.generation !== initialGeneration) {
                throw new Error('Yeast Worker projection generation changed');
            }
            node = initialNode ?? session.node;
        }
        if (!node || !isLiveRuntime(node, initialGeneration)) {
            return;
        }

        if (session.appliedProjectionRevision === record.revision) {
            return;
        }
        try {
            await node.setProjection(record.projection);
        } catch (error: unknown) {
            if (isLiveRuntime(node, initialGeneration)) {
                failCurrentRuntime(node, error);
            }
            throw error;
        }
        if (!isLiveRuntime(node, initialGeneration)) {
            throw new Error('Yeast Worker projection generation changed');
        }
        markProjectionApplied(record);
    });
}

/**
 * Preserve the existing fire-and-forget caller contract while ensuring a
 * dynamic projection failure still invalidates the runtime and publishes its
 * error through the runtime status path.
 */
export function setYeastRuntimeProjection(projection: readonly YeastProcessorProjectionItem[]): void {
    void applyYeastRuntimeProjection(projection).catch((error: unknown) => {
        logger.warn('[Yeast] Dynamic projection update failed:', error);
    });
}

type YeastRuntimeCommandResult =
    { delivered: true } | { delivered: false; reason: 'runtime-unavailable' | 'delivery-failed' };

/**
 * Commands are delivered only to the ready node; they are never retained for
 * projection replay or retried after an uncertain delivery.
 */
export async function sendYeastRuntimeCommand(command: YeastProcessorCommand): Promise<YeastRuntimeCommandResult> {
    const node = session.node;
    if (!node || session.status !== 'ready' || session.nodePromise) {
        return { delivered: false, reason: 'runtime-unavailable' };
    }
    const generation = session.generation;

    try {
        const ack = await enqueueRuntimeOperation(async () => {
            if (!isLiveRuntime(node, generation)) {
                throw new Error('Yeast Worker runtime generation changed');
            }
            return node.sendCommand(command);
        });
        if (!isLiveRuntime(node, generation) || !ack.accepted) {
            return { delivered: false, reason: 'delivery-failed' };
        }
        return { delivered: true };
    } catch (error: unknown) {
        if (session.node === node && session.generation === generation) {
            failCurrentRuntime(node, error);
        }
        return { delivered: false, reason: 'delivery-failed' };
    }
}

async function ensureYeastRuntimeInternal(
    input: {
        context: BaseAudioContext;
        projection: readonly YeastProcessorProjectionItem[];
    },
    initializationProjection?: ProjectionRecord,
    preparedRaw?: YeastWorkerResult,
    preparedIsCurrent?: () => boolean
): Promise<YeastWorkerResult | null> {
    prepareRuntimeContext(input.context);
    if (session.preparedWorker && !session.preparedWorker.owner.isCurrent()) retirePreparedWorker();
    if (session.preparedWorker) return null;
    if (session.nodePromise) {
        return session.nodePromise;
    }
    if (session.node) {
        return session.node;
    }

    const generation = session.generation;
    let initializationCurrent = preparedIsCurrent;
    session.status = 'initializing';
    session.error = undefined;

    const controller = preparedRaw ? null : new AbortController();
    if (preparedRaw) session.node = preparedRaw;
    if (controller) session.startupController = controller;
    const startup = preparedRaw
        ? Promise.resolve(preparedRaw)
        : createYeastWorker(input.context, { signal: controller?.signal });
    const nodePromise = startup
        .then(async (node) => {
            if (session.startupController === controller) session.startupController = null;
            if (session.generation !== generation || session.context !== input.context) {
                try {
                    node.destroy();
                } catch (error: unknown) {
                    logger.warn('[Yeast] Stale Worker runtime destroy failed:', error);
                }
                return null;
            }
            session.node = node;
            node.onTerminalError((error) => {
                if (isLiveRuntime(node, generation)) {
                    if (initializationCurrent && !initializationCurrent()) {
                        retireStalePreparedNode(node, preparedRaw, generation);
                    } else {
                        failCurrentRuntime(node, error);
                    }
                }
            });
            if (!isLiveRuntime(node, generation)) {
                return null;
            }
            node.onNotesOff((notes) => {
                if (!isLiveRuntime(node, generation)) {
                    return;
                }
                recordWorkerNotesOff(notes, generation);
                emitNotesOff(notes);
            });
            node.onPreview((preview) => {
                if (!isLiveRuntime(node, generation)) {
                    return;
                }
                try {
                    yeastPreviewTap.publish(preview);
                } catch {
                    // Preview capture is observational and cannot fail runtime work.
                }
            });
            try {
                const projectionToApply = initializationProjection ?? {
                    projection: session.projection,
                    revision: session.projectionRevision,
                };
                await node.setProjection(projectionToApply.projection);
                if (initializationCurrent && !initializationCurrent()) {
                    retireStalePreparedNode(node, preparedRaw, generation);
                    return null;
                }
                if (isLiveRuntime(node, generation) && session.context === input.context) {
                    markProjectionApplied(projectionToApply);
                }
            } catch (error: unknown) {
                if (session.node === node && session.generation === generation) {
                    if (initializationCurrent && !initializationCurrent()) {
                        retireStalePreparedNode(node, preparedRaw, generation);
                    } else {
                        failCurrentRuntime(node, error);
                    }
                }
                return null;
            }
            if (session.node !== node || session.generation !== generation || session.context !== input.context) {
                try {
                    node.destroy();
                } catch (error: unknown) {
                    logger.warn('[Yeast] Stale Worker runtime destroy failed:', error);
                }
                return null;
            }
            const pendingAllNotesOff = session.pendingAllNotesOff;
            session.pendingAllNotesOff = null;
            if (
                pendingAllNotesOff &&
                pendingAllNotesOff.context === input.context &&
                pendingAllNotesOff.generation === generation
            ) {
                if (!(await trySendAllNotesOff(node, pendingAllNotesOff.nowSamples, generation))) {
                    return null;
                }
            }
            initializationCurrent = undefined;
            session.status = 'ready';
            session.error = undefined;
            if (session.nodePromise === nodePromise) {
                session.nodePromise = null;
            }
            return node;
        })
        .catch((error: unknown) => {
            if (controller && session.startupController === controller) session.startupController = null;
            if (session.generation === generation && session.context === input.context) {
                const currentNode = session.node;
                if (currentNode) {
                    failCurrentRuntime(currentNode, error);
                } else {
                    destroyCurrentNode();
                }
                if (session.nodePromise === nodePromise) {
                    session.nodePromise = null;
                }
                setRuntimeUnavailable(error);
                logger.warn('[Yeast] Worker runtime unavailable:', error);
            }
            return null;
        });

    session.nodePromise = nodePromise;
    return nodePromise;
}

export async function ensureYeastRuntime(input: {
    context: BaseAudioContext;
    projection: readonly YeastProcessorProjectionItem[];
}): Promise<YeastWorkerResult | null> {
    recordProjection(input.projection);
    return ensureYeastRuntimeInternal(input);
}

export async function processYeastRuntimeBlock(input: ProcessYeastRuntimeBlockInput): Promise<MidiEvent[] | null> {
    const node = session.node;
    if (!node || session.status !== 'ready' || session.nodePromise || node.context !== input.context) {
        return null;
    }

    const generation = session.generation;
    const rackId = input.rackId ?? input.trackId;
    const routeId = input.routeId ?? input.trackId;
    try {
        return await enqueueRuntimeOperation(async () => {
            if (!isLiveRuntime(node, generation)) {
                throw new Error('Yeast Worker runtime changed during MIDI processing');
            }
            const transport = transportForRuntime(input.transport);
            const previewCapture = yeastPreviewTap.getCaptureState({ rackId, routeId, trackId: input.trackId });
            if (previewCapture.enabled) {
                rememberPreviewBinding({
                    rackId,
                    routeId,
                    trackId: input.trackId,
                    captureEpoch: previewCapture.captureEpoch,
                });
            }
            const processedEvents = await node.processBlock(
                input.events,
                input.blockStartSamples,
                input.blockEndSamples,
                transport,
                input.trackId,
                previewCapture.enabled,
                rackId,
                routeId,
                previewCapture.captureEpoch,
                input.preserveInputTrackIds
            );
            if (!isLiveRuntime(node, generation)) {
                throw new Error('Yeast Worker runtime changed during MIDI processing');
            }
            recordAcceptedOutputNotes(processedEvents, generation, input.trackId);
            return processedEvents;
        });
    } catch (error: unknown) {
        if (isLiveRuntime(node, generation)) {
            failCurrentRuntime(node, error);
        }
        throw error;
    }
}

async function prepareRawWorker(
    context: BaseAudioContext,
    generation: number,
    ticket: BrowserPlayStartup,
    projection: readonly YeastProcessorProjectionItem[]
): Promise<YeastWorkerResult | null> {
    const controller = new AbortController();
    const stage: PreparedWorker = {
        context: context,
        generation: generation,
        owner: ticket,
        controller,
        raw: null,
    };
    session.preparedWorker = stage;
    session.status = 'initializing';
    session.error = undefined;
    try {
        const raw = await createYeastWorker(context, {
            ...(ticket.allowExtendedStartup && projection.some((processor) => !processor.bypassed)
                ? { timeoutMs: BROWSER_PLAY_STARTUP_TIMEOUT_MS }
                : {}),
            signal: controller.signal,
        });
        if (
            session.preparedWorker !== stage ||
            !ticket.isCurrent() ||
            session.generation !== generation ||
            session.context !== context
        ) {
            raw.destroy();
            if (session.preparedWorker === stage) retirePreparedWorker();
            return null;
        }
        stage.raw = raw;
        return raw;
    } catch (error: unknown) {
        if (session.preparedWorker === stage) {
            const current = ticket.isCurrent() && session.generation === generation && session.context === context;
            retirePreparedWorker();
            if (current) {
                setRuntimeUnavailable(error);
                logger.warn('[Yeast] Worker runtime unavailable:', error);
            }
        }
        return null;
    }
}

export async function processYeastRuntimeTransaction(
    input: ProcessYeastRuntimeTransactionInput
): Promise<MidiEvent[] | null> {
    // A guarded delivery is judged where earlier queued installs have landed,
    // and records its projection only once it passes.
    const onlyWhileWorkerHolds = input.onlyWhileProjectionCurrent === true;
    const rackId = input.rackId ?? input.trackId;
    const routeId = input.routeId ?? input.trackId;
    const ticket = input.browserPlayStartup;
    if (ticket && !ticket.isCurrent()) return null;
    prepareRuntimeContext(input.context);
    const transactionGeneration = session.generation;
    if (session.preparedWorker && !session.preparedWorker.owner.isCurrent()) {
        retirePreparedWorker();
    }
    if (session.preparedWorker && session.preparedWorker.owner !== ticket) {
        return null;
    }

    let preparedRaw: YeastWorkerResult | undefined;
    if (ticket && !onlyWhileWorkerHolds && !session.node) {
        if (!ticket.isCurrent() || !ticket.claimColdStart()) return null;
        if (session.nodePromise) {
            const joined = await session.nodePromise;
            if (!joined || !ticket.isCurrent() || !isLiveRuntime(joined, transactionGeneration)) return null;
        } else {
            const raw = await prepareRawWorker(input.context, transactionGeneration, ticket, input.projection);
            if (!raw) return null;
            preparedRaw = raw;
        }
    }
    const callTimeRecord = onlyWhileWorkerHolds || ticket ? null : recordProjection(input.projection);

    return enqueueRuntimeOperation(async () => {
        if (session.preparedWorker && !session.preparedWorker.owner.isCurrent()) retirePreparedWorker();
        if (
            (ticket && !ticket.isCurrent()) ||
            (session.preparedWorker && session.preparedWorker.raw !== preparedRaw) ||
            session.generation !== transactionGeneration ||
            session.context !== input.context
        ) {
            if (session.preparedWorker?.raw === preparedRaw && preparedRaw) retirePreparedWorker();
            return null;
        }
        if (onlyWhileWorkerHolds && !workerHoldsProcessorsOf(input.projection)) {
            return null;
        }
        if (ticket && !preparedRaw && !session.node && !session.nodePromise) return null;
        const record = callTimeRecord ?? recordProjection(input.projection);
        if (preparedRaw) {
            const stage = session.preparedWorker;
            if (!stage || stage.raw !== preparedRaw || !stage.owner.isCurrent()) {
                if (stage?.raw === preparedRaw) retirePreparedWorker();
                return null;
            }
            session.preparedWorker = null;
        }
        const node = await ensureYeastRuntimeInternal(
            { context: input.context, projection: record.projection },
            record,
            preparedRaw,
            preparedRaw ? ticket?.isCurrent : undefined
        );
        if (!node || node.context !== input.context || (ticket && !ticket.isCurrent())) {
            if (node) retireStalePreparedNode(node, preparedRaw, transactionGeneration);
            return null;
        }

        const generation = session.generation;
        if (!isLiveRuntime(node, generation)) {
            throw new Error('Yeast Worker runtime changed during MIDI processing');
        }

        try {
            if (session.appliedProjectionRevision !== record.revision) {
                await node.setProjection(record.projection);
                if (!isLiveRuntime(node, generation)) {
                    throw new Error('Yeast Worker projection generation changed');
                }
                markProjectionApplied(record);
            }

            if (ticket && !ticket.isCurrent()) {
                retireStalePreparedNode(node, preparedRaw, generation);
                return null;
            }
            const transport = transportForRuntime(input.transport);
            const previewCapture = yeastPreviewTap.getCaptureState({ rackId, routeId, trackId: input.trackId });
            if (previewCapture.enabled) {
                rememberPreviewBinding({
                    rackId,
                    routeId,
                    trackId: input.trackId,
                    captureEpoch: previewCapture.captureEpoch,
                });
            }
            const processedEvents = await node.processBlock(
                input.events,
                input.blockStartSamples,
                input.blockEndSamples,
                transport,
                input.trackId,
                previewCapture.enabled,
                rackId,
                routeId,
                previewCapture.captureEpoch,
                input.preserveInputTrackIds
            );
            if (!isLiveRuntime(node, generation)) {
                throw new Error('Yeast Worker runtime changed during MIDI processing');
            }
            if (ticket && !ticket.isCurrent()) {
                retireStalePreparedNode(node, preparedRaw, generation);
                return null;
            }
            recordAcceptedOutputNotes(processedEvents, generation, input.trackId);
            return processedEvents;
        } catch (error: unknown) {
            if (isLiveRuntime(node, generation)) {
                if (ticket && !ticket.isCurrent()) {
                    invalidateCurrentRuntime(node);
                    session.status = 'uninitialized';
                    session.error = undefined;
                    return null;
                }
                failCurrentRuntime(node, error);
            }
            throw error;
        }
    });
}

export async function sendYeastRuntimeAllNotesOff(nowSamples: number): Promise<void> {
    retirePreviewBindings();
    const node = session.node;
    if (!node || session.status !== 'ready' || session.nodePromise) {
        if (session.context === null) {
            // There is no context to scope this panic to yet, so do not retain it.
            return;
        }
        // Panic is idempotent; keep only the latest request during initialization.
        session.pendingAllNotesOff = {
            context: session.context,
            generation: session.generation,
            nowSamples,
        };
        return;
    }

    const generation = session.generation;
    try {
        await enqueueRuntimeOperation(async () => {
            if (!isLiveRuntime(node, generation)) {
                throw new Error('Yeast Worker runtime generation changed');
            }
            await trySendAllNotesOff(node, nowSamples, generation);
        });
    } catch (error: unknown) {
        if (isLiveRuntime(node, generation)) {
            failCurrentRuntime(node, error);
        }
    }
}

export function setYeastRuntimeNotesOffHandler(handler: (notesOff: YeastNotesOffPayload[]) => void): void {
    session.onNotesOff = handler;
    flushPendingNotesOff();
}

export function setYeastRuntimeOutputPanicHandler(handler: () => void): void {
    session.onOutputPanic = handler;
    flushPendingOutputPanic();
}

export function destroyYeastRuntime(): void {
    retirePreparedWorker();
    retireOrdinaryStartup();
    if (
        session.context === null &&
        session.node === null &&
        session.nodePromise === null &&
        session.activeOutputNotes.size === 0
    ) {
        retirePreviewBindings(null);
        return;
    }

    const node = session.node;
    if (node) {
        invalidateCurrentRuntime(node);
    } else {
        settleRuntimeOutputNotes(session.generation);
        retirePreviewBindings(null);
        advanceRuntimeDiscontinuityEpoch();
        session.generation += 1;
        session.nodePromise = null;
        session.processTail = Promise.resolve();
        clearAppliedProjection();
        session.pendingAllNotesOff = null;
    }
    session.context = null;
    session.status = 'uninitialized';
    session.error = undefined;
}

export function getYeastRuntimeStatus(): YeastRuntimeStatus {
    return session.status;
}

export function getYeastRuntimeError(): string | undefined {
    return session.error;
}
