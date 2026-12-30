import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import type { YeastNotesOffPayload } from '../../events/YeastNotesOffPayload';
import type { MidiEvent, TransportInfo } from '../../models/MidiEvent';
import type { YeastProcessorCommand } from '../../models/YeastProcessorCommand';
import type { YeastProcessorProjection } from '../../models/YeastProcessorProjection';

const createWorker = vi.hoisted(() => vi.fn());
const retainedHmrState = vi.hoisted((): { value: unknown } => ({ value: undefined }));

vi.mock('../YeastWorkerClient', () => ({
    createYeastWorker: createWorker,
}));

vi.mock('#/utils/HMR/createHmrPersistentState', () => ({
    createHmrPersistentState: (_key: string, factory: () => unknown) => retainedHmrState.value ?? factory(),
}));

type Deferred<T> = {
    promise: Promise<T>;
    resolve: (value: T) => void;
};

type LegacyWorkletNode = {
    context: BaseAudioContext;
    processBlock: (
        events: readonly MidiEvent[],
        blockStart: number,
        blockEnd: number,
        transport: TransportInfo,
        trackId: string
    ) => Promise<MidiEvent[]>;
    sendCommand: (command: YeastProcessorCommand) => Promise<{ accepted: boolean }>;
    setProjection: (projection: YeastProcessorProjection) => Promise<void>;
    allNotesOff: (nowSamples: number) => Promise<void>;
    releasePreview?: (binding: { rackId: string; routeId: string; trackId: string; captureEpoch: number }) => void;
    onNotesOff: (handler: (notesOff: YeastNotesOffPayload[]) => void) => () => void;
    destroy: Mock<() => void>;
};

type LegacyRuntimeSession = {
    version: number;
    context: BaseAudioContext | null;
    node: LegacyWorkletNode | null;
    nodePromise: Promise<LegacyWorkletNode | null> | null;
    projection: YeastProcessorProjection;
    processTail: Promise<void>;
    generation: number;
    projectionRevision: number;
    appliedProjectionRevision: number;
    status: 'uninitialized' | 'initializing' | 'ready' | 'unavailable';
    error: string | undefined;
    onNotesOff: ((notesOff: YeastNotesOffPayload[]) => void) | null;
    pendingNotesOff?: YeastNotesOffPayload[];
    pendingAllNotesOff: { context: BaseAudioContext; generation: number; nowSamples: number } | null;
    activeOutputNotes?: Map<string, { generation: number; trackId: string; channel: number; note: number }>;
    previewBindings?: Map<string, { rackId: string; routeId: string; trackId: string; captureEpoch: number }>;
};

function deferred<T>(): Deferred<T> {
    let resolveDeferred!: (value: T) => void;
    const promise = new Promise<T>((resolve) => {
        resolveDeferred = resolve;
    });
    return { promise, resolve: resolveDeferred };
}

function makeLegacyNode(context: BaseAudioContext): LegacyWorkletNode {
    return {
        context,
        processBlock: vi.fn(() => Promise.resolve([])),
        sendCommand: vi.fn(() => Promise.resolve({ accepted: true })),
        setProjection: vi.fn(() => Promise.resolve()),
        allNotesOff: vi.fn(() => Promise.resolve()),
        onNotesOff: vi.fn(() => () => {}),
        destroy: vi.fn<() => void>(),
    };
}

function makeWorker(context: BaseAudioContext) {
    return {
        context,
        processBlock: vi.fn(() => Promise.resolve([])),
        sendCommand: vi.fn(() => Promise.resolve({ accepted: true })),
        setProjection: vi.fn(() => Promise.resolve()),
        allNotesOff: vi.fn(() => Promise.resolve()),
        releasePreview: vi.fn(),
        onNotesOff: vi.fn(() => () => {}),
        onPreview: vi.fn(() => () => {}),
        onTerminalError: vi.fn(() => () => {}),
        destroy: vi.fn<() => void>(),
    };
}

describe('yeastRuntime HMR migration', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.clearAllMocks();
        retainedHmrState.value = undefined;
    });

    it('revokes a retained v7 inline-preview generation without losing its serializable projection', async () => {
        const oldContext = {} as BaseAudioContext;
        const newContext = {} as BaseAudioContext;
        const oldNode = makeLegacyNode(oldContext);
        const stalePendingNode = makeLegacyNode(oldContext);
        const pendingNode = deferred<LegacyWorkletNode>();
        const projection: YeastProcessorProjection = [
            { id: 'arp-1', type: 'arpeggiator', bypassed: false, params: { rate_denom: 16 } },
        ];
        const onNotesOff = vi.fn();
        const oldProcessTail = Promise.resolve();
        const oldGeneration = 7;
        let legacySession!: LegacyRuntimeSession;
        const oldNodePromise = pendingNode.promise.then((node) => {
            if (legacySession.generation !== oldGeneration || legacySession.context !== oldContext) {
                node.destroy();
                return null;
            }
            legacySession.node = node;
            return node;
        });
        legacySession = {
            version: 7,
            context: oldContext,
            node: oldNode,
            nodePromise: oldNodePromise,
            projection,
            processTail: oldProcessTail,
            generation: oldGeneration,
            projectionRevision: 4,
            appliedProjectionRevision: 4,
            status: 'ready',
            error: 'stale Worklet error',
            onNotesOff,
            pendingAllNotesOff: { context: oldContext, generation: oldGeneration, nowSamples: 512 },
        };
        retainedHmrState.value = legacySession;

        const runtime = await import('../yeastRuntime');
        const panicOutputNotes = vi.fn();

        expect(legacySession.version).toBe(10);
        expect(legacySession.generation).toBe(oldGeneration + 1);
        expect(oldNode.destroy).toHaveBeenCalledTimes(1);
        expect(legacySession.context).toBeNull();
        expect(legacySession.node).toBeNull();
        expect(legacySession.nodePromise).toBeNull();
        expect(legacySession.processTail).not.toBe(oldProcessTail);
        expect(legacySession.projection).toBe(projection);
        expect(legacySession.projectionRevision).toBe(0);
        expect(legacySession.appliedProjectionRevision).toBe(0);
        expect(legacySession.status).toBe('uninitialized');
        expect(legacySession.error).toBeUndefined();
        expect(legacySession.onNotesOff).toBeNull();
        expect(legacySession.pendingNotesOff).toEqual([]);
        expect(legacySession.pendingAllNotesOff).toBeNull();
        expect(legacySession.activeOutputNotes).toEqual(new Map());
        expect(onNotesOff).not.toHaveBeenCalled();

        runtime.setYeastRuntimeOutputPanicHandler(panicOutputNotes);
        runtime.setYeastRuntimeOutputPanicHandler(panicOutputNotes);

        expect(panicOutputNotes).toHaveBeenCalledTimes(1);

        const worker = makeWorker(newContext);
        createWorker.mockResolvedValueOnce(worker);
        await expect(runtime.ensureYeastRuntime({ context: newContext, projection })).resolves.toBe(worker);

        pendingNode.resolve(stalePendingNode);
        await oldNodePromise;

        expect(createWorker).toHaveBeenCalledTimes(1);
        expect(worker.setProjection).toHaveBeenCalledWith(projection);
        expect(stalePendingNode.destroy).toHaveBeenCalledTimes(1);
        expect(legacySession.node).toBe(worker);
        expect(oldNode.processBlock).not.toHaveBeenCalled();
        expect(stalePendingNode.processBlock).not.toHaveBeenCalled();
    });

    it('defers retained v5 Worker output notes until the channel-complete sink is installed', async () => {
        const context = {} as BaseAudioContext;
        const worker = makeWorker(context);
        const onNotesOff = vi.fn<(payload: Array<{ trackId: string; notes: number[] }>) => void>();
        const generation = 11;
        const projection: YeastProcessorProjection = [
            { id: 'arp-1', type: 'arpeggiator', bypassed: false, params: { rate_denom: 16 } },
        ];
        const retainedSession: Omit<LegacyRuntimeSession, 'onNotesOff'> & {
            onNotesOff: (payload: Array<{ trackId: string; notes: number[] }>) => void;
        } = {
            version: 5,
            context,
            node: worker,
            nodePromise: null,
            projection,
            processTail: Promise.resolve(),
            generation,
            projectionRevision: 2,
            appliedProjectionRevision: 2,
            status: 'ready',
            error: undefined,
            onNotesOff,
            pendingAllNotesOff: null,
            activeOutputNotes: new Map([
                ['track-a:2:67', { generation, trackId: 'track-a', channel: 2, note: 67 }],
                ['track-a:3:67', { generation, trackId: 'track-a', channel: 3, note: 67 }],
            ]),
        };
        retainedHmrState.value = retainedSession;

        const runtime = await import('../yeastRuntime');
        const panicOutputNotes = vi.fn();

        expect(retainedSession.version).toBe(10);
        expect(retainedSession.generation).toBe(generation + 1);
        expect(retainedSession.projection).toBe(projection);
        expect(retainedSession.activeOutputNotes).toEqual(new Map());
        expect(onNotesOff).not.toHaveBeenCalled();
        const channelCompleteNotesOff = vi.fn();
        runtime.setYeastRuntimeNotesOffHandler(channelCompleteNotesOff);
        runtime.setYeastRuntimeNotesOffHandler(channelCompleteNotesOff);

        expect(channelCompleteNotesOff).toHaveBeenCalledTimes(1);
        expect(channelCompleteNotesOff).toHaveBeenCalledWith([
            {
                trackId: 'track-a',
                noteOffs: [
                    { channel: 2, note: 67 },
                    { channel: 3, note: 67 },
                ],
            },
        ]);
        expect(retainedSession.pendingNotesOff).toEqual([]);
        expect(worker.destroy).toHaveBeenCalledTimes(1);

        runtime.setYeastRuntimeOutputPanicHandler(panicOutputNotes);
        runtime.setYeastRuntimeOutputPanicHandler(panicOutputNotes);

        expect(panicOutputNotes).toHaveBeenCalledTimes(1);
    });

    it('delivers deferred v10 releases and panic from an idle retained session', async () => {
        const pending = [
            {
                trackId: 'track-old',
                noteOffs: [{ channel: 3, note: 64, noteInstanceId: 'old-voice', sampleFrame: 321 }],
            },
        ];
        const retainedSession = {
            version: 10,
            context: null,
            node: null,
            nodePromise: null,
            projection: [],
            appliedProjection: null,
            discontinuityEpoch: 0,
            sourceDiscontinuityEpoch: undefined,
            previewBindings: new Map(),
            processTail: Promise.resolve(),
            generation: 8,
            projectionRevision: 0,
            appliedProjectionRevision: 0,
            status: 'uninitialized',
            error: undefined,
            onNotesOff: null,
            pendingNotesOff: pending,
            onOutputPanic: null,
            pendingOutputPanic: true,
            pendingAllNotesOff: null,
            activeOutputNotes: new Map(),
            activeOutputVoiceCount: 0,
        };
        retainedHmrState.value = retainedSession;
        const runtime = await import('../yeastRuntime');
        const releases = vi.fn();
        const panic = vi.fn();
        runtime.setYeastRuntimeNotesOffHandler(releases);
        runtime.setYeastRuntimeNotesOffHandler(releases);
        runtime.setYeastRuntimeOutputPanicHandler(panic);
        runtime.setYeastRuntimeOutputPanicHandler(panic);
        expect(releases).toHaveBeenCalledTimes(1);
        expect(releases).toHaveBeenCalledWith(pending);
        expect(panic).toHaveBeenCalledTimes(1);
        expect(retainedSession.node).toBeNull();
        expect(retainedSession.generation).toBe(8);
    });

    it('delivers a retained idle v10 panic without manufacturing releases', async () => {
        retainedHmrState.value = {
            version: 10,
            context: null,
            node: null,
            nodePromise: null,
            projection: [],
            appliedProjection: null,
            processTail: Promise.resolve(),
            generation: 8,
            discontinuityEpoch: 0,
            sourceDiscontinuityEpoch: undefined,
            projectionRevision: 0,
            appliedProjectionRevision: 0,
            status: 'uninitialized',
            error: undefined,
            onNotesOff: null,
            pendingNotesOff: [],
            onOutputPanic: null,
            pendingOutputPanic: true,
            pendingAllNotesOff: null,
            activeOutputNotes: new Map(),
            activeOutputVoiceCount: 0,
            previewBindings: new Map(),
        };
        const runtime = await import('../yeastRuntime');
        const releases = vi.fn();
        const panic = vi.fn();
        runtime.setYeastRuntimeNotesOffHandler(releases);
        runtime.setYeastRuntimeOutputPanicHandler(panic);
        runtime.setYeastRuntimeOutputPanicHandler(panic);
        expect(releases).not.toHaveBeenCalled();
        expect(panic).toHaveBeenCalledTimes(1);
    });

    it('delivers deferred v10 releases before notes collected from the retained active worker', async () => {
        const context = {} as BaseAudioContext;
        const worker = makeWorker(context);
        const projection: YeastProcessorProjection = [];
        const pending = [
            {
                trackId: 'track-old',
                noteOffs: [{ channel: 3, note: 64, noteInstanceId: 'old-voice', sampleFrame: 321 }],
            },
        ];
        const retainedSession = {
            version: 10,
            context,
            node: worker,
            nodePromise: null,
            projection,
            appliedProjection: projection,
            discontinuityEpoch: 0,
            sourceDiscontinuityEpoch: undefined,
            previewBindings: new Map(),
            processTail: Promise.resolve(),
            generation: 8,
            projectionRevision: 0,
            appliedProjectionRevision: 0,
            status: 'ready',
            error: undefined,
            onNotesOff: null,
            pendingNotesOff: pending,
            onOutputPanic: null,
            pendingOutputPanic: true,
            pendingAllNotesOff: null,
            activeOutputNotes: new Map([
                ['track-new:1:72', { generation: 8, trackId: 'track-new', channel: 1, note: 72, voiceCount: 2 }],
            ]),
            activeOutputVoiceCount: 2,
        };
        retainedHmrState.value = retainedSession;
        const runtime = await import('../yeastRuntime');
        const releases = vi.fn();
        const panic = vi.fn();
        runtime.setYeastRuntimeNotesOffHandler(releases);
        runtime.setYeastRuntimeNotesOffHandler(releases);
        runtime.setYeastRuntimeOutputPanicHandler(panic);
        runtime.setYeastRuntimeOutputPanicHandler(panic);
        expect(releases).toHaveBeenCalledTimes(1);
        expect(releases).toHaveBeenCalledWith([
            ...pending,
            {
                trackId: 'track-new',
                noteOffs: [
                    { channel: 1, note: 72 },
                    { channel: 1, note: 72 },
                ],
            },
        ]);
        expect(panic).toHaveBeenCalledTimes(1);
        expect(worker.destroy).toHaveBeenCalledTimes(1);
        expect(retainedSession.generation).toBe(9);
    });

    it('retires a retained same-version raw-only stage on reload', async () => {
        const context = {} as BaseAudioContext;
        const controller = new AbortController();
        const raw = makeWorker(context);
        const retainedSession = {
            version: 10,
            context,
            node: null,
            nodePromise: null,
            preparedWorker: {
                context,
                generation: 12,
                owner: { isCurrent: () => true, claimColdStart: () => true, allowExtendedStartup: true },
                controller,
                raw,
            },
            projection: [],
            processTail: Promise.resolve(),
            generation: 12,
            projectionRevision: 0,
            appliedProjectionRevision: 0,
            status: 'initializing' as const,
            error: undefined,
            onNotesOff: null,
            pendingAllNotesOff: null,
            activeOutputNotes: new Map(),
        };
        retainedHmrState.value = retainedSession;

        const runtime = await import('../yeastRuntime');

        expect(controller.signal.aborted).toBe(true);
        expect(raw.destroy).toHaveBeenCalledTimes(1);
        expect(retainedSession.preparedWorker).toBeNull();
        expect(retainedSession.node).toBeNull();
        expect(runtime.getYeastRuntimeStatus()).toBe('uninitialized');
    });

    it('recreates a retained same-version Worker so preview listeners bind to the new module', async () => {
        const context = {} as BaseAudioContext;
        const retainedWorker = makeWorker(context);
        const replacementWorker = makeWorker(context);
        const projection: YeastProcessorProjection = [
            { id: 'arp-1', type: 'arpeggiator', bypassed: false, params: { rate_denom: 16 } },
        ];
        const retainedSession: LegacyRuntimeSession = {
            version: 10,
            context,
            node: retainedWorker,
            nodePromise: null,
            projection,
            processTail: Promise.resolve(),
            generation: 13,
            projectionRevision: 3,
            appliedProjectionRevision: 3,
            status: 'ready',
            error: undefined,
            onNotesOff: null,
            pendingAllNotesOff: null,
            activeOutputNotes: new Map(),
        };
        retainedHmrState.value = retainedSession;
        createWorker.mockResolvedValueOnce(replacementWorker);

        const runtime = await import('../yeastRuntime');

        expect(retainedWorker.destroy).toHaveBeenCalledTimes(1);
        await expect(runtime.ensureYeastRuntime({ context, projection })).resolves.toBe(replacementWorker);
        expect(replacementWorker.onPreview).toHaveBeenCalledTimes(1);
        expect(replacementWorker.setProjection).toHaveBeenCalledWith(projection);
        expect(retainedSession.node).toBe(replacementWorker);
    });

    it('releases retained preview bindings before destroying a same-version HMR Worker', async () => {
        const context = {} as BaseAudioContext;
        const retainedWorker = makeWorker(context);
        const binding = { rackId: 'rack-a', routeId: 'track-a', trackId: 'track-a', captureEpoch: 7 };
        const lifecycle: string[] = [];
        retainedWorker.releasePreview.mockImplementationOnce(() => {
            lifecycle.push('release');
        });
        retainedWorker.destroy.mockImplementationOnce(() => {
            lifecycle.push('destroy');
        });
        retainedHmrState.value = {
            version: 10,
            context,
            node: retainedWorker,
            nodePromise: null,
            projection: [],
            processTail: Promise.resolve(),
            generation: 17,
            projectionRevision: 0,
            appliedProjectionRevision: 0,
            status: 'ready',
            error: undefined,
            onNotesOff: null,
            pendingAllNotesOff: null,
            activeOutputNotes: new Map(),
            previewBindings: new Map([['rack-a\u0000track-a\u0000track-a', binding]]),
        } satisfies LegacyRuntimeSession;

        await import('../yeastRuntime');

        expect(retainedWorker.releasePreview).toHaveBeenCalledWith(binding);
        expect(lifecycle).toEqual(['release', 'destroy']);
    });
});
