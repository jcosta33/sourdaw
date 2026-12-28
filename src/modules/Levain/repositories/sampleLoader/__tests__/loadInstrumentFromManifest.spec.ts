import { setImmediate as drainEventLoop } from 'node:timers/promises';

import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';

import { closeLevainPort } from '#/infra/audioWorklet/levainPortLifetime';
import { LEVAIN_SAMPLE_CHUNK_FLOATS, LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT } from '#/infra/audioWorklet/levainSampleChunk';
import { LEVAIN_ZONE_TABLE_CHUNK_ENTRIES } from '#/infra/audioWorklet/levainZoneTableChunk';

import { decodedBankResource } from '../decodedBankResource';
import { fetchAndDecode } from '../fetchAndDecode';
import { loadInstrumentFromManifest } from '../loadInstrumentFromManifest';
import { isSharedBankOwnerEndedError } from '../sharedBankOwnerEnded';

/**
 * The zone-table builder port, standing in for the Worker: tables of the right
 * LUT size for the request, every slot empty except the first, which lists
 * every zone. Synchronous work behind a resolved promise.
 */
const buildZoneTables = vi.fn(
    (
        request: { zones: readonly { zoneId: number }[]; numArticulations: number; numMics: number },
        _signal?: AbortSignal
    ): Promise<{ lut: Uint32Array; arena: Uint32Array }> => {
        const lut = new Uint32Array(request.numArticulations * request.numMics * 128 * 16 * 2);
        lut[1] = request.zones.length;
        return Promise.resolve({ lut, arena: Uint32Array.from(request.zones, (zone) => zone.zoneId) });
    }
);

/** Table chunks a load of the fake builder's tables posts: one LUT chunk and one arena chunk. */
const FAKE_TABLE_CHUNKS = 2;

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock('../fetchAndDecode', () => {
    const buffer = new SharedArrayBuffer(Float32Array.BYTES_PER_ELEMENT * 2);
    return {
        fetchAndDecode: vi.fn().mockResolvedValue({
            data: new Float32Array(buffer),
            frameCount: 1,
            channels: 2,
            sampleRate: 44100,
        }),
    };
});

const MANIFEST = {
    version: 1,
    instrumentId: 'violin-1',
    sampleRate: 44100,
    micPositions: ['close'],
    articulations: [
        {
            type: 'sustain',
            id: 0,
            zones: [
                {
                    file: 'a.wav',
                    rootNote: 60,
                    loKey: 0,
                    hiKey: 127,
                    loVel: 0,
                    hiVel: 127,
                    rrPos: 0,
                    rrLen: 1,
                    micId: 0,
                    isRelease: false,
                    loopMode: 'none',
                    loopStart: 0,
                    loopEnd: 0,
                    loopCrossfade: 0,
                    gainDb: 0,
                    attack: 0,
                    decay: 0,
                    sustain: 1,
                    release: 0,
                },
            ],
        },
    ],
};

function mockFetchOk(): void {
    vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: () => Promise.resolve(MANIFEST),
        })
    );
}

type FakePostMessage = (message: unknown, transfer?: Transferable[] | StructuredSerializeOptions) => void;

type FakePort = MessagePort & {
    postMessage: ReturnType<typeof vi.fn<FakePostMessage>>;
    emit: (message: unknown) => void;
    /** The most chunks that were ever posted and not yet answered at once. */
    peakUnacknowledgedChunks: () => number;
    /** Run the answers a 'queued' worklet holds, in arrival order. */
    drainWorklet: () => void;
    readNextWorkletMessage: () => void;
};

type MakePortOptions = {
    holdDescriptors?: boolean;
    uploadRequired?: boolean;
    manualUploadDecision?: boolean;
    autoComplete?: boolean;
    commitError?: string;
    /**
     * Model the processor's own commit timing: `commitSampleBank` clears the
     * pending token synchronously (as `_completeSampleBankLoad` does,
     * levainProcessor.ts ~:285-291) but the test emits the terminal
     * `sampleBankLoaded` itself, later — so a race between an abort and that
     * still-unset reply can be driven deterministically instead of via timers.
     */
    deferCommit?: boolean;
    /**
     * Model the processor going silent on further messages once it is
     * disposing or has faulted — it never answers a matched
     * `abortSampleBank` with its own `sampleBankError`, so a test can prove
     * the handshake settles from the out-of-band `disposed`/`error` message
     * alone, not from the ordinary abort-races-a-reply path already covered
     * by "aborts the active worklet transaction while waiting for its commit
     * acknowledgement".
     */
    silenceAbortReply?: boolean;
    /**
     * Release steps the fake worklet needs before it answers `done: true` to a
     * `releaseRetiredBank` request (default 1). It answers each request once,
     * so a loop that never stopped would still end.
     */
    releaseSteps?: number;
    /**
     * Never answer a `releaseRetiredBank` request: the test emits every reply
     * itself, so it decides when, and for which token, the worklet reports.
     */
    manualRelease?: boolean;
    /**
     * Model a processor that faulted before any load registered on this port:
     * the `error` it posted then reached no listener, so it answers a
     * `beginSampleBank` or a `releaseRetiredBank` by posting that fault again
     * (levainProcessor.ts `_answerAfterFault`) and nothing else.
     */
    faultedBeforeLoad?: string;
    /**
     * How the fake worklet answers a `sampleChunk`: 'now' with a microtask,
     * 'later' with a macrotask (so a loader that does not wait piles chunks
     * up), 'never' (a processor that stopped answering mid-sample), or
     * 'queued' (a worklet reading its port in order: each answer, and the
     * reply to a later abort, wait in a queue until `drainWorklet` runs them
     * in the order the messages arrived).
     */
    chunkAnswers?: 'now' | 'later' | 'never' | 'queued';
    /** Refuse the first queued chunk; later queued chunks are still read but receive no ACK. */
    refuseFirstQueuedChunk?: boolean;
    /**
     * Model a port that is closed by the time the loader aborts: posting
     * `abortSampleBank` throws.
     */
    abortPostThrows?: boolean;
    /** Share the count of unanswered chunks between ports, to bound them across concurrent loads. */
    chunkTally?: ChunkTally;
};

type ChunkTally = { unanswered: number; peak: number };

/**
 * A fake worklet port modelled on `levainProcessor.ts`'s own token bookkeeping
 * (~:178, ~:285-343, ~:513-517): it tracks the one load token it considers
 * pending and only answers a matched `abortSampleBank` — exactly like the
 * real processor's `abortSampleBank` case, which is a no-op once
 * `_bankLoadToken` no longer matches (already committed, or a different
 * load).
 */
function makePort(options: MakePortOptions = {}): FakePort {
    const listeners = new Set<(event: MessageEvent<unknown>) => void>();
    let pendingToken: number | null = null;
    let releaseRequests = 0;
    let refusedChunk = false;
    const workletQueue: Array<() => void> = [];
    const tally: ChunkTally = options.chunkTally ?? { unanswered: 0, peak: 0 };
    function emit(message: unknown): void {
        const event = { data: message } as MessageEvent<unknown>;
        for (const listener of listeners) {
            listener(event);
        }
    }
    const postMessage = vi.fn<FakePostMessage>((message) => {
        if (!isRecord(message) || typeof message.loadToken !== 'number') {
            return;
        }
        if (
            options.faultedBeforeLoad !== undefined &&
            (message.type === 'beginSampleBank' || message.type === 'releaseRetiredBank')
        ) {
            queueMicrotask(() => {
                emit({ type: 'error', message: options.faultedBeforeLoad });
            });
            return;
        }
        if (message.type === 'zoneDescriptorChunk') {
            if (!options.holdDescriptors) {
                queueMicrotask(() =>
                    emit({ type: 'zoneDescriptorChunkWritten', loadToken: message.loadToken, start: message.start })
                );
            }
            return;
        }
        if (message.type === 'sampleChunk' || message.type === 'zoneTableChunk') {
            tally.unanswered++;
            tally.peak = Math.max(tally.peak, tally.unanswered);
            const answer = (): void => {
                tally.unanswered--;
                if (options.refuseFirstQueuedChunk && !refusedChunk) {
                    refusedChunk = true;
                    pendingToken = null;
                    emit({ type: 'sampleBankError', loadToken: message.loadToken, message: 'first chunk refused' });
                    return;
                }
                if (options.refuseFirstQueuedChunk) {
                    return;
                }
                if (message.type === 'sampleChunk') {
                    emit({
                        type: 'sampleChunkWritten',
                        loadToken: message.loadToken,
                        sampleId: message.sampleId,
                        floatOffset: message.floatOffset,
                    });
                    return;
                }
                emit({
                    type: 'zoneTableChunkWritten',
                    loadToken: message.loadToken,
                    table: message.table,
                    start: message.start,
                });
            };
            const answers = options.chunkAnswers ?? 'now';
            if (answers === 'now') {
                queueMicrotask(answer);
            } else if (answers === 'later') {
                setTimeout(answer, 0);
            } else if (answers === 'queued') {
                workletQueue.push(answer);
            }
            return;
        }
        if (message.type === 'beginSampleBank') {
            pendingToken = message.loadToken;
            if (!options.manualUploadDecision) {
                queueMicrotask(() => {
                    emit({
                        type: 'sampleBankUploadDecision',
                        loadToken: message.loadToken,
                        uploadRequired: options.uploadRequired ?? true,
                    });
                });
            }
            return;
        }
        if (message.type === 'commitSampleBank') {
            if (options.autoComplete === false) {
                // Models a commit still in flight (e.g. a shared-bank
                // follower awaiting its owner) — the token stays pending.
                return;
            }
            // The real processor clears its token synchronously on commit,
            // before the reply is even queued.
            pendingToken = null;
            if (options.deferCommit) {
                return;
            }
            // The worklet handles messages in order, so its commit reply never
            // overtakes the acknowledgement of a chunk posted before it.
            const replyToCommit = (): void => {
                if (options.commitError) {
                    emit({ type: 'sampleBankError', loadToken: message.loadToken, message: options.commitError });
                    return;
                }
                emit({ type: 'sampleBankLoaded', loadToken: message.loadToken });
            };
            if (options.chunkAnswers === 'later') {
                setTimeout(replyToCommit, 0);
            } else {
                queueMicrotask(replyToCommit);
            }
            return;
        }
        if (message.type === 'releaseRetiredBank') {
            if (options.manualRelease) {
                return;
            }
            releaseRequests++;
            const done = releaseRequests >= (options.releaseSteps ?? 1);
            const replyToRelease = (): void => {
                emit({ type: 'retiredBankReleased', loadToken: message.loadToken, done });
            };
            if (options.chunkAnswers === 'queued') {
                workletQueue.push(replyToRelease);
            } else {
                queueMicrotask(replyToRelease);
            }
            return;
        }
        if (message.type === 'abortSampleBank') {
            if (options.abortPostThrows) {
                throw new Error('port is closed');
            }
            if (message.loadToken !== pendingToken) {
                // Matches `msg.loadToken === this._bankLoadToken` failing on
                // the real processor: already committed, or a stale token.
                return;
            }
            pendingToken = null;
            if (options.silenceAbortReply) {
                return;
            }
            const replyToAbort = (): void => {
                emit({
                    type: 'sampleBankError',
                    loadToken: message.loadToken,
                    message: 'Levain sample bank load was aborted',
                });
            };
            if (options.chunkAnswers === 'queued') {
                workletQueue.push(replyToAbort);
            } else {
                queueMicrotask(replyToAbort);
            }
        }
    });
    return {
        postMessage,
        emit,
        peakUnacknowledgedChunks: () => tally.peak,
        drainWorklet: () => {
            for (const run of workletQueue.splice(0)) {
                run();
            }
        },
        readNextWorkletMessage: () => workletQueue.shift()?.(),
        addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
            if (typeof listener === 'function') {
                listeners.add(listener);
            }
        },
        removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
            if (typeof listener === 'function') {
                listeners.delete(listener);
            }
        },
    } as unknown as FakePort;
}

function pause(milliseconds: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function postedTypes(port: Pick<FakePort, 'postMessage'>): string[] {
    return port.postMessage.mock.calls.map((c) => (c[0] as { type: string }).type);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function getPostedSampleData(call: unknown[] | undefined): Float32Array {
    const message: unknown = call?.[0];
    if (!isRecord(message) || message.type !== 'sampleChunk' || !(message.data instanceof Float32Array)) {
        throw new Error('Expected a sampleChunk message with Float32Array data');
    }
    return message.data;
}

/** Messages that upload one sample's PCM, in the order the loader posts them. */
const UPLOAD_TYPES = ['beginSample', 'sampleChunk', 'sealSample'];

function postedMessages(port: Pick<FakePort, 'postMessage'>): Record<string, unknown>[] {
    return port.postMessage.mock.calls.map(([message]) => message as Record<string, unknown>);
}

function postedDescriptors(port: FakePort): Record<string, unknown>[] {
    return postedMessages(port)
        .filter((message) => message.type === 'zoneDescriptorChunk')
        .flatMap((message) => message.descriptors as Record<string, unknown>[]);
}

describe('loadInstrumentFromManifest', () => {
    const activeChunkLoads = new Set<{
        controller: AbortController;
        port: FakePort;
        promise: Promise<unknown>;
    }>();

    beforeEach(() => {
        decodedBankResource.clear();
        mockFetchOk();
    });

    afterEach(async () => {
        try {
            for (const load of activeChunkLoads) {
                load.controller.abort();
                load.port.emit({ type: 'disposed' });
            }
            if (activeChunkLoads.size > 0) {
                await vi.waitFor(() => {
                    for (const load of activeChunkLoads) {
                        load.port.drainWorklet();
                    }
                    expect(activeChunkLoads.size).toBe(0);
                });
            }
        } finally {
            decodedBankResource.clear();
            vi.unstubAllGlobals();
            vi.clearAllMocks();
        }
    });

    it('reports only acknowledged current shipment activity and releases decoded admission after commit', async () => {
        const port = makePort({ chunkAnswers: 'queued', autoComplete: false, manualUploadDecision: true });
        const progress = vi.fn();
        const controller = new AbortController();
        const loading = loadInstrumentFromManifest({
            manifestUrl: '/m.json',
            basePath: '/base',
            expectedInstrumentId: 'violin-1',
            nodePort: port,
            buildZoneTables,
            onProgress: progress,
            signal: controller.signal,
        });
        const settled = Promise.allSettled([loading]);
        const activityEvents = () => progress.mock.calls.filter(([event]) => typeof event !== 'number');
        try {
            await vi.waitFor(() => expect(postedTypes(port)).toContain('beginSampleBank'));
            const begin = postedMessages(port).find((message) => message.type === 'beginSampleBank')!;
            expect(activityEvents()).toEqual([[{ type: 'activity' }]]);
            const grantActivities = activityEvents().length;
            port.emit({ type: 'sampleBankUploadDecision', loadToken: -1, uploadRequired: true });
            expect(activityEvents()).toHaveLength(grantActivities);
            expect(postedTypes(port)).not.toContain('sampleChunk');
            port.emit({ type: 'sampleBankUploadDecision', loadToken: begin.loadToken, uploadRequired: true });
            await vi.waitFor(() => expect(postedTypes(port)).toContain('sampleChunk'));
            expect(activityEvents()).toHaveLength(grantActivities + 2);
            const decisionActivities = activityEvents().length;
            const chunk = postedMessages(port).find((message) => message.type === 'sampleChunk');
            if (!chunk) {
                throw new Error('Expected sample chunk');
            }
            const chunkAck = {
                type: 'sampleChunkWritten',
                loadToken: begin.loadToken,
                sampleId: chunk.sampleId,
                floatOffset: chunk.floatOffset,
            };
            port.emit({ ...chunkAck, loadToken: -1 });
            expect(activityEvents()).toHaveLength(decisionActivities);
            port.drainWorklet();
            await vi.waitFor(() => {
                port.drainWorklet();
                expect(postedTypes(port)).toContain('commitSampleBank');
            });
            expect(activityEvents().length).toBeGreaterThan(decisionActivities);
            expect(decodedBankResource.getDiagnostics().activeLeases).toBe(1);
            const beforeCommit = progress.mock.calls.length;
            port.emit(chunkAck);
            expect(progress).toHaveBeenCalledTimes(beforeCommit);
            port.emit({ type: 'sampleBankLoaded', loadToken: begin.loadToken });
            await loading;
            expect(decodedBankResource.getDiagnostics().activeLeases).toBe(0);
            const afterCommit = progress.mock.calls.length;
            port.emit(chunkAck);
            expect(progress).toHaveBeenCalledTimes(afterCommit);
        } finally {
            controller.abort();
            port.emit({ type: 'disposed' });
            port.drainWorklet();
            await settled;
        }
    });

    it.each(['dependent', 'cached', 'unknown-owner', 'other-owner', 'prior-publication', 'zone-pending'] as const)(
        'shares only accepted PCM activity with a locally complete %s consumer',
        async (mode) => {
            const ports: FakePort[] = [];
            const controllers: AbortController[] = [];
            const promises: Promise<unknown>[] = [];
            function start(port: FakePort, onProgress = vi.fn()) {
                ports.push(port);
                const controller = new AbortController();
                controllers.push(controller);
                const promise = loadInstrumentFromManifest({
                    manifestUrl: '/shipment/manifest.json',
                    basePath: '/shipment',
                    expectedInstrumentId: 'violin-1',
                    nodePort: port,
                    buildZoneTables,
                    onProgress,
                    signal: controller.signal,
                });
                promises.push(promise);
                void promise.catch(() => {});
                return { promise, onProgress };
            }
            const owner = makePort({ chunkAnswers: 'never', autoComplete: false });
            start(owner);
            try {
                await vi.waitFor(() => expect(postedTypes(owner)).toContain('commitSampleBank'));
                const ownerToken = postedMessages(owner).find(
                    (message) => message.type === 'beginSampleBank'
                )!.loadToken;
                owner.emit({ type: 'zoneTableChunkWritten', loadToken: ownerToken, table: 'lut', start: 0 });
                owner.emit({ type: 'zoneTableChunkWritten', loadToken: ownerToken, table: 'arena', start: 0 });
                let ownerLoadToken = ownerToken;
                if (mode === 'other-owner') {
                    const independentOwner = makePort({ chunkAnswers: 'never', autoComplete: false });
                    start(independentOwner);
                    await vi.waitFor(() => expect(postedTypes(independentOwner)).toContain('commitSampleBank'));
                    ownerLoadToken = postedMessages(independentOwner).find(
                        (message) => message.type === 'beginSampleBank'
                    )!.loadToken;
                    expect(ownerLoadToken).not.toBe(ownerToken);
                    independentOwner.emit({
                        type: 'zoneTableChunkWritten',
                        loadToken: ownerLoadToken,
                        table: 'lut',
                        start: 0,
                    });
                    independentOwner.emit({
                        type: 'zoneTableChunkWritten',
                        loadToken: ownerLoadToken,
                        table: 'arena',
                        start: 0,
                    });
                }
                if (mode === 'prior-publication') {
                    const acquire = decodedBankResource.acquire.bind(decodedBankResource);
                    vi.spyOn(decodedBankResource, 'acquire').mockImplementationOnce(async (input) => {
                        const lease = await acquire(input);
                        return { ...lease, bank: { ...lease.bank, bankKey: `${lease.bank.bankKey}:replacement` } };
                    });
                }
                const follower = makePort({
                    manualUploadDecision: true,
                    autoComplete: false,
                    chunkAnswers: mode === 'zone-pending' ? 'never' : 'now',
                });
                const { onProgress } = start(follower);
                await vi.waitFor(() => expect(postedTypes(follower)).toContain('beginSampleBank'));
                const followerToken = postedMessages(follower).find(
                    (message) => message.type === 'beginSampleBank'
                )!.loadToken;
                const decision: Record<string, unknown> = {
                    type: 'sampleBankUploadDecision',
                    loadToken: followerToken,
                    uploadRequired: false,
                };
                if (mode !== 'cached') {
                    decision.ownerLoadToken = mode === 'unknown-owner' ? 1_000_000 : ownerLoadToken;
                }
                follower.emit(decision);
                await vi.waitFor(() => expect(postedTypes(follower)).toContain('commitSampleBank'));
                const count = onProgress.mock.calls.length;
                owner.emit({ type: 'sampleChunkWritten', loadToken: -1, sampleId: 0, floatOffset: 0 });
                owner.emit({ type: 'sampleChunkWritten', loadToken: ownerToken, sampleId: 999, floatOffset: 0 });
                expect(onProgress).toHaveBeenCalledTimes(count);
                owner.emit({ type: 'sampleChunkWritten', loadToken: ownerToken, sampleId: 0, floatOffset: 0 });
                expect(onProgress).toHaveBeenCalledTimes(count + (mode === 'dependent' ? 1 : 0));
                const after = onProgress.mock.calls.length;
                owner.emit({ type: 'sampleChunkWritten', loadToken: ownerToken, sampleId: 0, floatOffset: 0 });
                expect(onProgress).toHaveBeenCalledTimes(after);
                // PCM answers cannot consume a zone reservation or make this follower dependent.
                follower.emit({ type: 'sampleChunkWritten', loadToken: followerToken, sampleId: 0, floatOffset: 0 });
                expect(onProgress).toHaveBeenCalledTimes(after);
                if (mode === 'zone-pending') {
                    follower.emit({ type: 'zoneTableChunkWritten', loadToken: followerToken, table: 'lut', start: 0 });
                    follower.emit({
                        type: 'zoneTableChunkWritten',
                        loadToken: followerToken,
                        table: 'arena',
                        start: 0,
                    });
                    expect(onProgress).toHaveBeenCalledTimes(after + 2);
                }
                // The one-shot decision cannot replace the accepted dependency.
                follower.emit({
                    type: 'sampleBankUploadDecision',
                    loadToken: followerToken,
                    uploadRequired: false,
                    ownerLoadToken: 1_000_000,
                });
                expect(onProgress).toHaveBeenCalledTimes(after + (mode === 'zone-pending' ? 2 : 0));
                controllers[1]?.abort();
                const aborted = onProgress.mock.calls.length;
                owner.emit({ type: 'sampleChunkWritten', loadToken: ownerToken, sampleId: 0, floatOffset: 0 });
                expect(onProgress).toHaveBeenCalledTimes(aborted);
            } finally {
                for (const controller of controllers) {
                    controller.abort();
                }
                for (const port of ports) {
                    port.emit({ type: 'disposed' });
                }
                await Promise.allSettled(promises);
                vi.restoreAllMocks();
            }
        }
    );

    it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, 'owner', 'self', 'uploading'])(
        'rejects invalid owner decision metadata %s',
        async (owner) => {
            const port = makePort({ manualUploadDecision: true });
            const loading = loadInstrumentFromManifest({
                manifestUrl: '/m.json',
                basePath: '/base',
                expectedInstrumentId: 'violin-1',
                nodePort: port,
                buildZoneTables,
            });
            const rejected = expect(loading).rejects.toThrow('invalid shared bank owner load token');
            await vi.waitFor(() => expect(postedTypes(port)).toContain('beginSampleBank'));
            const loadToken = postedMessages(port).find((message) => message.type === 'beginSampleBank')!.loadToken;
            let ownerLoadToken: unknown = owner;
            if (owner === 'self') {
                ownerLoadToken = loadToken;
            }
            if (owner === 'uploading') {
                ownerLoadToken = 1_000_000;
            }
            port.emit({
                type: 'sampleBankUploadDecision',
                loadToken,
                uploadRequired: owner === 'uploading',
                ownerLoadToken,
            });
            await rejected;
            expect(postedTypes(port)).not.toContain('sampleChunk');
            expect(decodedBankResource.getDiagnostics().activeLeases).toBe(0);
        }
    );

    it('does not renew admission when an abort lands after the upload decision settles', async () => {
        const port = makePort({ manualUploadDecision: true });
        const progress = vi.fn();
        const controller = new AbortController();
        const loading = loadInstrumentFromManifest({
            manifestUrl: '/m.json',
            basePath: '/base',
            expectedInstrumentId: 'violin-1',
            nodePort: port,
            buildZoneTables,
            onProgress: progress,
            signal: controller.signal,
        });
        const settled = Promise.allSettled([loading]);
        try {
            await vi.waitFor(() => expect(postedTypes(port)).toContain('beginSampleBank'));
            const begin = postedMessages(port).find((message) => message.type === 'beginSampleBank')!;
            const activityCount = progress.mock.calls.filter(([event]) => typeof event !== 'number').length;
            expect(activityCount).toBe(1);
            // The decision resolves while the handshake still listens, and the
            // abort lands in the same turn, so the loader's continuation runs
            // under an aborted signal while its progress listener is still
            // registered. A renewal from that continuation would be observed;
            // settling the load before the decision is sent would not.
            port.emit({ type: 'sampleBankUploadDecision', loadToken: begin.loadToken, uploadRequired: true });
            controller.abort();
            await expect(loading).rejects.toMatchObject({ name: 'AbortError' });
            expect(progress.mock.calls.filter(([event]) => typeof event !== 'number')).toHaveLength(activityCount);
        } finally {
            controller.abort();
            port.emit({ type: 'disposed' });
            port.drainWorklet();
            await settled;
        }
    });

    it('builds the zone map for a normal (un-aborted) load', async () => {
        const port = makePort();

        await loadInstrumentFromManifest({
            manifestUrl: '/m.json',
            buildZoneTables,
            basePath: '/base',
            expectedInstrumentId: 'violin-1',
            nodePort: port,
        });

        expect(decodedBankResource.getDiagnostics().activeLeases).toBe(0);
        const types = postedTypes(port);
        expect(types).toContain('beginSampleBank');
        expect(types).toContain('commitSampleBank');
        expect(types.filter((type) => UPLOAD_TYPES.includes(type))).toEqual(UPLOAD_TYPES);
        expect(types.indexOf('beginSampleBank')).toBeLessThan(types.indexOf('beginSample'));
        expect(types.indexOf('sealSample')).toBeLessThan(types.indexOf('commitSampleBank'));
        const beginCall = port.postMessage.mock.calls.find(([message]) => {
            return (message as { type: string }).type === 'beginSampleBank';
        });
        const beginSampleCall = port.postMessage.mock.calls.find(([message]) => {
            return (message as { type: string }).type === 'beginSample';
        });
        const beginMessage: unknown = beginCall?.[0];
        const beginSampleMessage: unknown = beginSampleCall?.[0];
        if (!isRecord(beginMessage) || !isRecord(beginSampleMessage)) {
            throw new Error('Expected beginSampleBank and beginSample messages');
        }
        expect(beginSampleCall).toHaveLength(1);
        expect(beginMessage.instrumentId).toBe('violin-1');
        expect(beginSampleMessage.loadToken).toBe(beginMessage.loadToken);
        const uploadMessages = postedMessages(port).filter(
            (message) => typeof message.type === 'string' && UPLOAD_TYPES.includes(message.type)
        );
        expect(uploadMessages.every((message) => message.loadToken === beginMessage.loadToken)).toBe(true);
        const zoneAndBuildMessages = port.postMessage.mock.calls
            .map(([message]) => message as { type: string; loadToken?: number })
            .filter((message) => message.type === 'addZone' || message.type === 'commitSampleBank');
        expect(zoneAndBuildMessages.every((message) => message.loadToken === beginMessage.loadToken)).toBe(true);
    });

    it('resolves the validated sample-end loop sentinel against decoded frame count', async () => {
        const port = makePort();
        const manifest = {
            ...MANIFEST,
            articulations: [
                {
                    ...MANIFEST.articulations[0],
                    zones: [{ ...MANIFEST.articulations[0]!.zones[0], loopMode: 'forward' }],
                },
            ],
        };
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValue({
                ok: true,
                status: 200,
                json: () => Promise.resolve(manifest),
            })
        );

        await loadInstrumentFromManifest({
            manifestUrl: '/m.json',
            buildZoneTables,
            basePath: '/base',
            expectedInstrumentId: 'violin-1',
            nodePort: port,
        });

        const addZone = postedDescriptors(port)[0];
        expect(addZone).toMatchObject({ loopMode: 'forward', loopStart: 0, loopEnd: 1, loopCrossfade: 0 });
    });

    it('registers each recorded legato transition against its own sample id', async () => {
        const port = makePort();
        const manifest = {
            ...MANIFEST,
            legatoTransitions: [
                {
                    file: 'slur-up-2.wav',
                    interval: 2,
                    transitionType: 'slurred',
                    dynamic: 'mf',
                    crossfadeOutMs: 80,
                },
            ],
        };
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValue({
                ok: true,
                status: 200,
                json: () => Promise.resolve(manifest),
            })
        );

        await loadInstrumentFromManifest({
            manifestUrl: '/m.json',
            buildZoneTables,
            basePath: '/base',
            expectedInstrumentId: 'violin-1',
            nodePort: port,
        });

        const messages = port.postMessage.mock.calls.map(([message]) => message as Record<string, unknown>);
        const uploaded = messages.filter((message) => message.type === 'beginSample');
        // The transition's PCM is a second file the bank would otherwise never
        // fetch: the zone list only names `a.wav`.
        expect(uploaded).toHaveLength(2);
        const transitionSampleId = uploaded[1]!.sampleId;

        const registered = messages.filter((message) => message.type === 'addLegatoTransition');
        expect(registered).toHaveLength(1);
        expect(registered[0]).toMatchObject({
            sampleId: transitionSampleId,
            interval: 2,
            transitionType: 'slurred',
            dynamic: 'mf',
            crossfadeOutMs: 80,
        });
        expect(registered[0]).not.toHaveProperty('crossfadeInMs');
    });

    it('carries a microphone position on a tagged transition and omits it on a shared one', async () => {
        const port = makePort();
        const manifest = {
            ...MANIFEST,
            legatoTransitions: [
                {
                    file: 'slur-room.wav',
                    interval: 2,
                    transitionType: 'slurred',
                    dynamic: 'mf',
                    crossfadeOutMs: 80,
                    micId: 0,
                },
                {
                    file: 'slur-shared.wav',
                    interval: 2,
                    transitionType: 'slurred',
                    dynamic: 'mf',
                    crossfadeOutMs: 80,
                },
            ],
        };
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValue({
                ok: true,
                status: 200,
                json: () => Promise.resolve(manifest),
            })
        );

        await loadInstrumentFromManifest({
            manifestUrl: '/m.json',
            buildZoneTables,
            basePath: '/base',
            expectedInstrumentId: 'violin-1',
            nodePort: port,
        });

        const registered = port.postMessage.mock.calls
            .map(([message]) => message as Record<string, unknown>)
            .filter((message) => message.type === 'addLegatoTransition');
        expect(registered).toHaveLength(2);
        expect(registered[0]).toMatchObject({ micId: 0 });
        expect(registered[1]).not.toHaveProperty('micId');
    });

    it('posts no legato transition for a bank that authors none', async () => {
        const port = makePort();

        await loadInstrumentFromManifest({
            manifestUrl: '/m.json',
            buildZoneTables,
            basePath: '/base',
            expectedInstrumentId: 'violin-1',
            nodePort: port,
        });

        expect(postedTypes(port)).not.toContain('addLegatoTransition');
    });

    describe('uploading a sample in bounded chunks', () => {
        const FRAMES = 2 * LEVAIN_SAMPLE_CHUNK_FLOATS + 5;

        /** A decoded sample the way the bank holds it: PCM in a SharedArrayBuffer. */
        function stubLargeSample(): Float32Array {
            const data = new Float32Array(new SharedArrayBuffer(FRAMES * Float32Array.BYTES_PER_ELEMENT));
            for (let index = 0; index < FRAMES; index++) {
                data[index] = index + 1;
            }
            vi.mocked(fetchAndDecode).mockResolvedValueOnce({
                data,
                frameCount: FRAMES,
                channels: 1,
                sampleRate: 44100,
            });
            return data;
        }

        function load(port: FakePort, signal?: AbortSignal): Promise<unknown> {
            return loadInstrumentFromManifest({
                manifestUrl: '/m.json',
                buildZoneTables,
                basePath: '/base',
                expectedInstrumentId: 'violin-1',
                nodePort: port,
                signal,
            });
        }

        it('posts a begin, chunks no longer than the ceiling in order, then a seal', async () => {
            const source = stubLargeSample();
            const port = makePort();

            await load(port);

            const upload = postedMessages(port).filter(
                (message) => typeof message.type === 'string' && UPLOAD_TYPES.includes(message.type)
            );
            expect(upload.map((message) => message.type)).toEqual([
                'beginSample',
                'sampleChunk',
                'sampleChunk',
                'sampleChunk',
                'sealSample',
            ]);
            expect(upload[0]).toMatchObject({ sampleId: 0, frameCount: FRAMES, channels: 1, sampleRate: 44100 });
            const chunks = upload.filter((message) => message.type === 'sampleChunk');
            expect(chunks.map((message) => (message.data as Float32Array).length)).toEqual([
                LEVAIN_SAMPLE_CHUNK_FLOATS,
                LEVAIN_SAMPLE_CHUNK_FLOATS,
                5,
            ]);
            expect(chunks.every((message) => message.sampleId === 0)).toBe(true);
            expect(chunks.map((message) => message.floatOffset)).toEqual([
                0,
                LEVAIN_SAMPLE_CHUNK_FLOATS,
                2 * LEVAIN_SAMPLE_CHUNK_FLOATS,
            ]);
            const rejoined = chunks.flatMap((message) => [...(message.data as Float32Array)]);
            expect(rejoined).toEqual([...source]);
        });

        it('transfers each chunk as its own copy and leaves the cached bank intact', async () => {
            const source = stubLargeSample();
            const port = makePort();

            await load(port);

            const chunkCalls = port.postMessage.mock.calls.filter(
                ([message]) => (message as { type: string }).type === 'sampleChunk'
            );
            expect(chunkCalls).toHaveLength(3);
            for (const [message, transfer] of chunkCalls) {
                const data = (message as { data: Float32Array }).data;
                expect(transfer).toEqual([data.buffer]);
                expect(data.buffer).not.toBe(source.buffer);
            }
            expect(source.buffer.byteLength).toBe(FRAMES * Float32Array.BYTES_PER_ELEMENT);
        });

        describe('waiting for the worklet to acknowledge chunks', () => {
            const MANY_FRAMES = 7 * LEVAIN_SAMPLE_CHUNK_FLOATS + 5;

            function stubManyChunks(): void {
                const data = new Float32Array(new SharedArrayBuffer(MANY_FRAMES * Float32Array.BYTES_PER_ELEMENT));
                vi.mocked(fetchAndDecode).mockResolvedValueOnce({
                    data,
                    frameCount: MANY_FRAMES,
                    channels: 1,
                    sampleRate: 44100,
                });
            }

            function chunkCount(port: FakePort): number {
                return postedTypes(port).filter((type) => type === 'sampleChunk').length;
            }

            it('does not return another PCM credit for a duplicate active chunk acknowledgement', async () => {
                stubManyChunks();
                const port = makePort({ chunkAnswers: 'never' });
                const pending = load(port);
                const settled = Promise.allSettled([pending]);
                try {
                    await vi.waitFor(() => expect(chunkCount(port)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT));
                    const first = postedMessages(port).find((message) => message.type === 'sampleChunk');
                    if (!first) {
                        throw new Error('Expected the first sample chunk');
                    }
                    const ack = {
                        type: 'sampleChunkWritten',
                        loadToken: first.loadToken,
                        sampleId: first.sampleId,
                        floatOffset: first.floatOffset,
                    };
                    expect(first.floatOffset).toBe(0);
                    port.emit(ack);
                    await vi.waitFor(() => expect(chunkCount(port)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT + 1));
                    port.emit(ack);
                    await drainEventLoop();
                    expect(chunkCount(port)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT + 1);
                    const second = postedMessages(port).filter((message) => message.type === 'sampleChunk')[1];
                    if (!second) {
                        throw new Error('Expected the second sample chunk');
                    }
                    expect(second.floatOffset).toBe(LEVAIN_SAMPLE_CHUNK_FLOATS);
                    port.emit({
                        type: 'sampleChunkWritten',
                        loadToken: second.loadToken,
                        sampleId: second.sampleId,
                        floatOffset: second.floatOffset,
                    });
                    await vi.waitFor(() => expect(chunkCount(port)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT + 2));
                } finally {
                    port.emit({ type: 'disposed' });
                    await settled;
                }
            });

            it('never has more chunks unacknowledged than the in-flight limit, and still posts them all', async () => {
                stubManyChunks();
                const port = makePort({ chunkAnswers: 'later' });

                await load(port);

                expect(chunkCount(port)).toBe(8);
                expect(port.peakUnacknowledgedChunks()).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT);
                expect(postedTypes(port)).toContain('sealSample');
            });

            /** Share decoded PCM across ports so their worklet shipments compete for chunk credits. */
            function loadChunkBank(
                port: FakePort,
                name: string,
                signal?: AbortSignal,
                mode: 'shared' | 'distinct' = 'shared',
                onProgress?: (progress: number | { type: 'activity' }) => void
            ): Promise<unknown> {
                const controller = new AbortController();
                const promise = loadInstrumentFromManifest({
                    manifestUrl: '/m.json',
                    buildZoneTables,
                    basePath: mode === 'shared' ? '/shared-chunk-budget' : `/${name}`,
                    expectedInstrumentId: 'violin-1',
                    nodePort: port,
                    signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
                    onProgress,
                });
                const load = { controller, port, promise };
                activeChunkLoads.add(load);
                void promise.then(
                    () => activeChunkLoads.delete(load),
                    () => activeChunkLoads.delete(load)
                );
                return promise;
            }

            it('bounds the unacknowledged chunks of concurrent loads on different ports together', async () => {
                const tally: ChunkTally = { unanswered: 0, peak: 0 };
                const ports = [
                    makePort({ chunkAnswers: 'later', chunkTally: tally, autoComplete: false }),
                    makePort({ chunkAnswers: 'later', chunkTally: tally }),
                    makePort({ chunkAnswers: 'later', chunkTally: tally }),
                ];
                stubManyChunks();
                const loads = ports.map((port, index) => loadChunkBank(port, `bank-${index}`));
                let firstSettled = false;
                void loads[0]!.then(
                    () => {
                        firstSettled = true;
                    },
                    () => {
                        firstSettled = true;
                    }
                );
                try {
                    await vi.waitFor(() => {
                        expect(postedTypes(ports[0]!)).toContain('commitSampleBank');
                        expect(chunkCount(ports[1]!)).toBeGreaterThan(0);
                        expect(chunkCount(ports[2]!)).toBeGreaterThan(0);
                    });
                    expect(firstSettled).toBe(false);
                    expect(tally.peak).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT);
                } finally {
                    const firstToken = postedMessages(ports[0]!)[0]?.loadToken;
                    if (typeof firstToken === 'number' && postedTypes(ports[0]!).includes('commitSampleBank')) {
                        ports[0]!.emit({ type: 'sampleBankLoaded', loadToken: firstToken });
                    }
                }
                await Promise.all(loads);
                expect(ports.map(chunkCount)).toEqual([8, 8, 8]);
            });

            it('keeps a distinct bank off its port until the predecessor shipment is acknowledged', async () => {
                const firstPort = makePort({ autoComplete: false });
                const secondPort = makePort();
                const firstController = new AbortController();
                const secondController = new AbortController();
                const secondProgress = vi.fn();
                stubManyChunks();
                const first = loadChunkBank(firstPort, 'distinct-first', firstController.signal, 'distinct');
                await vi.waitFor(() => expect(postedTypes(firstPort)).toContain('commitSampleBank'));
                const firstToken = postedMessages(firstPort)[0]!.loadToken;
                stubManyChunks();
                const second = loadChunkBank(
                    secondPort,
                    'distinct-second',
                    secondController.signal,
                    'distinct',
                    secondProgress
                );
                try {
                    await vi.waitFor(() => expect(secondProgress).toHaveBeenCalledWith(0));
                    expect(postedTypes(secondPort)).toEqual([]);
                    expect(vi.mocked(fetchAndDecode)).toHaveBeenCalledTimes(1);
                    firstPort.emit({ type: 'sampleBankLoaded', loadToken: firstToken });
                    await first;
                    await vi.waitFor(() => expect(postedTypes(secondPort)).toContain('beginSampleBank'));
                    await second;
                    expect(chunkCount(secondPort)).toBe(8);
                } finally {
                    firstController.abort();
                    secondController.abort();
                    firstPort.emit({ type: 'disposed' });
                    secondPort.emit({ type: 'disposed' });
                    await Promise.allSettled([first, second]);
                }
            });

            it('frees the credits of a load that is aborted, so the loads queued behind it finish', async () => {
                const tally: ChunkTally = { unanswered: 0, peak: 0 };
                const holder = makePort({ chunkAnswers: 'never', chunkTally: tally });
                const second = makePort({ chunkAnswers: 'now', chunkTally: tally });
                const third = makePort({ chunkAnswers: 'now', chunkTally: tally });
                stubManyChunks();
                const controller = new AbortController();
                const holding = loadChunkBank(holder, 'holder', controller.signal);
                void holding.catch(() => {});
                await vi.waitFor(() => {
                    expect(chunkCount(holder)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT);
                });
                const secondLoad = loadChunkBank(second, 'second');
                await vi.waitFor(() => {
                    expect(postedTypes(second)).toContain('beginSample');
                });
                const thirdLoad = loadChunkBank(third, 'third');
                await vi.waitFor(() => {
                    expect(postedTypes(third)).toContain('beginSample');
                });
                expect([chunkCount(second), chunkCount(third)]).toEqual([0, 0]);

                controller.abort();

                await expect(holding).rejects.toMatchObject({ name: 'AbortError' });
                await Promise.all([secondLoad, thirdLoad]);
                expect([chunkCount(second), chunkCount(third)]).toEqual([8, 8]);
            }, 5000);

            it('returns exactly the credits it held, however the loads ended, so the budget never grows', async () => {
                const holder = makePort({ chunkAnswers: 'never' });
                const waiting = makePort({ chunkAnswers: 'never' });
                const next = makePort({ chunkAnswers: 'never' });
                stubManyChunks();
                const holderController = new AbortController();
                const waitingController = new AbortController();
                const holding = loadChunkBank(holder, 'budget-holder', holderController.signal);
                await vi.waitFor(() => {
                    expect(chunkCount(holder)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT);
                });
                // The fake worklet answers this abort with a sampleBankError, so
                // the load's wait is both aborted and failed.
                const queued = loadChunkBank(waiting, 'budget-waiting', waitingController.signal);
                await vi.waitFor(() => {
                    expect(postedTypes(waiting)).toContain('beginSample');
                });
                waitingController.abort();
                holderController.abort();
                await Promise.allSettled([holding, queued]);
                const controller = new AbortController();

                stubManyChunks();
                const fresh = loadChunkBank(next, 'budget-next', controller.signal, 'distinct');
                void fresh.catch(() => {});
                await vi.waitFor(() => {
                    expect(chunkCount(next)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT);
                });
                await pause(20);

                expect(chunkCount(next)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT);
                controller.abort();
                await Promise.allSettled([fresh]);
            }, 5000);

            it('keeps the credits of an aborted load until the worklet has passed its queued chunks', async () => {
                const tally: ChunkTally = { unanswered: 0, peak: 0 };
                const aborted = makePort({ chunkAnswers: 'queued', chunkTally: tally });
                const waiting = makePort({ chunkAnswers: 'now', chunkTally: tally });
                stubManyChunks();
                const controller = new AbortController();
                const first = loadChunkBank(aborted, 'passed-a', controller.signal);
                void first.catch(() => {});
                await vi.waitFor(() => {
                    expect(chunkCount(aborted)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT);
                });
                const second = loadChunkBank(waiting, 'passed-b');
                await vi.waitFor(() => {
                    expect(postedTypes(waiting)).toContain('beginSample');
                });

                controller.abort();

                await expect(first).rejects.toMatchObject({ name: 'AbortError' });
                await pause(20);
                // The worklet still holds the four chunks ahead of the abort.
                expect(chunkCount(waiting)).toBe(0);

                aborted.drainWorklet();

                await second;
                expect(chunkCount(waiting)).toBe(8);
                expect(tally.peak).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT);
            }, 5000);

            it('holds credits after an abort post throws until the owner closes the port', async () => {
                const closed = makePort({ chunkAnswers: 'never', abortPostThrows: true });
                closed.close = vi.fn();
                const waiting = makePort({ chunkAnswers: 'now' });
                stubManyChunks();
                const controller = new AbortController();
                const first = loadChunkBank(closed, 'closed-a', controller.signal);
                void first.catch(() => {});
                const settlements: Promise<unknown>[] = [first];
                try {
                    await vi.waitFor(() => expect(chunkCount(closed)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT));
                    const second = loadChunkBank(waiting, 'closed-b');
                    settlements.push(Promise.allSettled([second]));
                    await vi.waitFor(() => expect(postedTypes(waiting)).toContain('beginSample'));
                    controller.abort();
                    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
                    expect(chunkCount(waiting)).toBe(0);
                    expect(postedTypes(closed)).not.toContain('releaseRetiredBank');
                    closeLevainPort(closed);
                    await vi.waitFor(() => expect(chunkCount(waiting)).toBe(8));
                    await second;
                } finally {
                    controller.abort();
                    closed.emit({ type: 'disposed' });
                    waiting.emit({ type: 'disposed' });
                    await Promise.allSettled(settlements);
                }
            }, 5000);

            it('passes on a credit granted to a waiter in the turn the waiter is aborted', async () => {
                // A holder that posted exactly the limit (its sample chunks and
                // its zone-table chunks) and then waits on its commit, a waiter queued behind it, and a credit freed in the
                // same turn the waiter is aborted.
                const holderData = new Float32Array(
                    new SharedArrayBuffer(
                        (LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT - FAKE_TABLE_CHUNKS) *
                            LEVAIN_SAMPLE_CHUNK_FLOATS *
                            Float32Array.BYTES_PER_ELEMENT
                    )
                );
                vi.mocked(fetchAndDecode).mockResolvedValueOnce({
                    data: holderData,
                    frameCount: holderData.length,
                    channels: 1,
                    sampleRate: 44100,
                });
                const holder = makePort({ chunkAnswers: 'never', autoComplete: false });
                const waiter = makePort({ chunkAnswers: 'never' });
                const holderController = new AbortController();
                const waiterController = new AbortController();
                const holding = loadChunkBank(holder, 'handoff-holder', holderController.signal);
                void holding.catch(() => {});
                await vi.waitFor(() => {
                    expect(postedTypes(holder)).toContain('commitSampleBank');
                });
                const waiting = loadChunkBank(waiter, 'handoff-waiter', waiterController.signal);
                void waiting.catch(() => {});
                await vi.waitFor(() => {
                    expect(postedTypes(waiter)).toContain('beginSample');
                });
                const holderToken = (postedMessages(holder)[0] as { loadToken: number }).loadToken;

                waiterController.abort();
                holder.emit({ type: 'sampleChunkWritten', loadToken: holderToken, sampleId: 0, floatOffset: 0 });

                await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
                holderController.abort();
                await expect(holding).rejects.toBeDefined();
                const next = makePort({ chunkAnswers: 'never' });
                const controller = new AbortController();
                stubManyChunks();
                const fresh = loadChunkBank(next, 'handoff-next', controller.signal, 'distinct');
                void fresh.catch(() => {});
                await vi.waitFor(() => {
                    expect(chunkCount(next)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT);
                });
                controller.abort();
                await Promise.allSettled([fresh]);
            }, 5000);

            it.each(['sampleBankError', 'error', 'disposed', 'abort'] as const)(
                'returns a granted credit without posting PCM when %s ends the waiter before continuation',
                async (terminal) => {
                    const holderData = new Float32Array(
                        new SharedArrayBuffer(
                            (LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT - FAKE_TABLE_CHUNKS) *
                                LEVAIN_SAMPLE_CHUNK_FLOATS *
                                Float32Array.BYTES_PER_ELEMENT
                        )
                    );
                    vi.mocked(fetchAndDecode).mockResolvedValueOnce({
                        data: holderData,
                        frameCount: holderData.length,
                        channels: 1,
                        sampleRate: 44100,
                    });
                    const holder = makePort({ chunkAnswers: 'never', autoComplete: false });
                    const waiter = makePort({ chunkAnswers: 'never' });
                    const next = makePort({ chunkAnswers: 'never' });
                    const holderController = new AbortController();
                    const waiterController = new AbortController();
                    const nextController = new AbortController();
                    const settled: Promise<unknown>[] = [];
                    const holding = loadChunkBank(holder, `grant-${terminal}-holder`, holderController.signal);
                    settled.push(holding);
                    void holding.catch(() => {});
                    try {
                        await vi.waitFor(() => {
                            expect(postedTypes(holder)).toContain('commitSampleBank');
                        });
                        const waiting = loadChunkBank(waiter, `grant-${terminal}-waiter`, waiterController.signal);
                        settled.push(waiting);
                        void waiting.catch(() => {});
                        await vi.waitFor(() => {
                            expect(postedTypes(waiter)).toContain('beginSample');
                        });
                        const holderToken = postedMessages(holder)[0]!.loadToken;
                        const waiterToken = postedMessages(waiter)[0]!.loadToken;

                        // Grant the queued reservation, then end its load in the
                        // same turn, before the reservation continuation can run.
                        holder.emit({
                            type: 'sampleChunkWritten',
                            loadToken: holderToken,
                            sampleId: 0,
                            floatOffset: 0,
                        });
                        if (terminal === 'abort') {
                            waiterController.abort();
                        } else {
                            waiter.emit({ type: terminal, loadToken: waiterToken, message: 'ended after grant' });
                        }

                        await expect(waiting).rejects.toBeDefined();
                        expect(chunkCount(waiter)).toBe(0);
                        expect(postedTypes(waiter)).not.toContain('sealSample');
                        holderController.abort();
                        await expect(holding).rejects.toBeDefined();

                        stubManyChunks();
                        const fresh = loadChunkBank(next, `grant-${terminal}-next`, nextController.signal, 'distinct');
                        settled.push(fresh);
                        void fresh.catch(() => {});
                        await vi.waitFor(() => {
                            expect(chunkCount(next)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT);
                        });
                        nextController.abort();
                        await expect(fresh).rejects.toMatchObject({ name: 'AbortError' });
                        expect(chunkCount(next)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT);
                        expect(next.peakUnacknowledgedChunks()).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT);
                    } finally {
                        holderController.abort();
                        waiterController.abort();
                        nextController.abort();
                        await Promise.allSettled(settled);
                    }
                },
                5000
            );

            it('serves loads waiting for a credit in the order they asked', async () => {
                const holder = makePort({ chunkAnswers: 'never' });
                const early = makePort({ chunkAnswers: 'never' });
                const late = makePort({ chunkAnswers: 'never' });
                stubManyChunks();
                const controller = new AbortController();
                const earlyController = new AbortController();
                const lateController = new AbortController();
                const settled = [loadChunkBank(holder, 'fifo-holder', controller.signal)];
                await vi.waitFor(() => {
                    expect(chunkCount(holder)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT);
                });
                settled.push(loadChunkBank(early, 'fifo-early', earlyController.signal));
                await vi.waitFor(() => {
                    expect(postedTypes(early)).toContain('beginSample');
                });
                settled.push(loadChunkBank(late, 'fifo-late', lateController.signal));
                await vi.waitFor(() => {
                    expect(postedTypes(late)).toContain('beginSample');
                });
                for (const load of settled) {
                    void load.catch(() => {});
                }
                expect([chunkCount(early), chunkCount(late)]).toEqual([0, 0]);

                // The holder asked first (its fifth chunk waits), then early, then late:
                // each credit it gives back goes to the oldest asker, in turn.
                const holderToken = (postedMessages(holder)[0] as { loadToken: number }).loadToken;
                holder.emit({ type: 'sampleChunkWritten', loadToken: holderToken, sampleId: 0, floatOffset: 0 });
                await vi.waitFor(() => {
                    expect(chunkCount(holder)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT + 1);
                });
                expect([chunkCount(early), chunkCount(late)]).toEqual([0, 0]);

                holder.emit({
                    type: 'sampleChunkWritten',
                    loadToken: holderToken,
                    sampleId: 0,
                    floatOffset: LEVAIN_SAMPLE_CHUNK_FLOATS,
                });
                await vi.waitFor(() => {
                    expect(chunkCount(early)).toBe(1);
                });
                expect(chunkCount(late)).toBe(0);

                holder.emit({
                    type: 'sampleChunkWritten',
                    loadToken: holderToken,
                    sampleId: 0,
                    floatOffset: 2 * LEVAIN_SAMPLE_CHUNK_FLOATS,
                });
                await vi.waitFor(() => {
                    expect(chunkCount(late)).toBe(1);
                });
                expect(chunkCount(early)).toBe(1);
                controller.abort();
                earlyController.abort();
                lateController.abort();
                await Promise.allSettled(settled);
            }, 5000);

            it("ignores an acknowledgement and an error that carry another load's token", async () => {
                stubManyChunks();
                const port = makePort({ chunkAnswers: 'never' });
                let outcome: 'pending' | 'resolved' | 'rejected' = 'pending';
                const pending = load(port).then(
                    () => {
                        outcome = 'resolved';
                    },
                    () => {
                        outcome = 'rejected';
                    }
                );
                await vi.waitFor(() => {
                    expect(chunkCount(port)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT);
                });
                const loadToken = (postedMessages(port)[0] as { loadToken: number }).loadToken;
                const foreignToken = loadToken + 1000;

                port.emit({ type: 'sampleChunkWritten', loadToken: foreignToken, sampleId: 0, floatOffset: 0 });
                port.emit({ type: 'sampleBankError', loadToken: foreignToken, message: 'someone else failed' });
                await pause(20);

                expect(chunkCount(port)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT);
                expect(outcome).toBe('pending');

                const answered = new Set<Record<string, unknown>>();
                while (outcome === 'pending') {
                    for (const message of postedMessages(port)) {
                        if (answered.has(message)) {
                            continue;
                        }
                        if (message.type === 'sampleChunk') {
                            answered.add(message);
                            port.emit({
                                type: 'sampleChunkWritten',
                                loadToken,
                                sampleId: message.sampleId,
                                floatOffset: message.floatOffset,
                            });
                        } else if (message.type === 'zoneTableChunk') {
                            answered.add(message);
                            port.emit({
                                type: 'zoneTableChunkWritten',
                                loadToken,
                                table: message.table,
                                start: message.start,
                            });
                        }
                    }
                    await pause(0);
                }
                await pending;

                expect(outcome).toBe('resolved');
                expect(chunkCount(port)).toBe(8);
            }, 5000);

            it.each(['disposed', 'error'] as const)(
                'settles the load when the processor ends (%s) while it waits for an acknowledgement',
                async (type) => {
                    stubManyChunks();
                    const port = makePort({ chunkAnswers: 'never' });
                    const pending = load(port);
                    void pending.catch(() => {});
                    await vi.waitFor(() => {
                        expect(chunkCount(port)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT);
                    });

                    port.emit({ type, message: 'trapped' });

                    await expect(pending).rejects.toThrow(/processor ended/);
                    expect(chunkCount(port)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT);
                    expect(postedTypes(port)).not.toContain('sealSample');
                },
                2000
            );

            it('settles the load when the worklet refuses a chunk while it waits for an acknowledgement', async () => {
                stubManyChunks();
                const port = makePort({ chunkAnswers: 'never' });
                const pending = load(port);
                void pending.catch(() => {});
                await vi.waitFor(() => {
                    expect(chunkCount(port)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT);
                });
                const loadToken = (postedMessages(port)[0] as { loadToken: number }).loadToken;

                port.emit({ type: 'sampleBankError', loadToken, message: 'Levain sample chunk does not fit' });

                await expect(pending).rejects.toThrow(/does not fit/);
                expect(postedTypes(port)).not.toContain('sealSample');
            }, 2000);

            it('holds credits and the same-port fence when a retirement post throws', async () => {
                stubManyChunks();
                const holder = makePort({ chunkAnswers: 'never' });
                holder.close = vi.fn();
                const forward = holder.postMessage.getMockImplementation();
                if (!forward) {
                    throw new Error('Expected fake post implementation');
                }
                holder.postMessage.mockImplementation((message, transfer) => {
                    if (isRecord(message) && message.type === 'releaseRetiredBank') {
                        throw new Error('retirement post failed');
                    }
                    return forward(message, transfer);
                });
                const controller = new AbortController();
                const first = loadChunkBank(holder, 'retire-throw-holder', controller.signal);
                const settlements = [Promise.allSettled([first])];
                const other = makePort({ chunkAnswers: 'later' });
                try {
                    await vi.waitFor(() => expect(chunkCount(holder)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT));
                    const waiting = loadChunkBank(other, 'retire-throw-other');
                    settlements.push(Promise.allSettled([waiting]));
                    await vi.waitFor(() => expect(postedTypes(other)).toContain('beginSample'));
                    const same = loadChunkBank(holder, 'retire-throw-same');
                    settlements.push(Promise.allSettled([same]));
                    await vi.waitFor(() => expect(decodedBankResource.getDiagnostics().activeLeases).toBe(3));
                    expect(postedTypes(holder).filter((type) => type === 'beginSampleBank')).toHaveLength(1);
                    controller.abort();
                    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
                    expect(postedTypes(holder)).toContain('releaseRetiredBank');
                    expect(chunkCount(other)).toBe(0);
                    expect(postedTypes(holder).filter((type) => type === 'beginSampleBank')).toHaveLength(1);
                    closeLevainPort(holder);
                    await expect(same).rejects.toThrow('port closed');
                    await vi.waitFor(() => expect(chunkCount(other)).toBe(8));
                    await waiting;
                } finally {
                    controller.abort();
                    holder.emit({ type: 'disposed' });
                    other.emit({ type: 'disposed' });
                    await Promise.all(settlements);
                }
            }, 5000);

            it('returns only the credit for a chunk whose post throws', async () => {
                stubManyChunks();
                const holder = makePort({ chunkAnswers: 'never', manualRelease: true });
                holder.close = vi.fn();
                const forward = holder.postMessage.getMockImplementation();
                if (!forward) {
                    throw new Error('Expected fake post implementation');
                }
                let attempts = 0;
                holder.postMessage.mockImplementation((message, transfer) => {
                    if (
                        isRecord(message) &&
                        message.type === 'sampleChunk' &&
                        ++attempts === LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT
                    ) {
                        throw new Error('chunk post failed');
                    }
                    return forward(message, transfer);
                });
                const first = loadChunkBank(holder, 'throw-holder');
                const settlements = [Promise.allSettled([first])];
                const waiter = makePort({ chunkAnswers: 'never' });
                const controller = new AbortController();
                try {
                    await expect(first).rejects.toThrow('chunk post failed');
                    const second = loadChunkBank(waiter, 'throw-waiter', controller.signal);
                    settlements.push(Promise.allSettled([second]));
                    await vi.waitFor(() => expect(chunkCount(waiter)).toBe(1));
                    expect(chunkCount(waiter)).toBe(1);
                    closeLevainPort(holder);
                    await vi.waitFor(() => expect(chunkCount(waiter)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT));
                } finally {
                    controller.abort();
                    holder.emit({ type: 'disposed' });
                    waiter.emit({ type: 'disposed' });
                    await Promise.all(settlements);
                }
            }, 5000);

            it('returns all held upload credits when the owner closes a silent port', async () => {
                stubManyChunks();
                const holder = makePort({ chunkAnswers: 'never', silenceAbortReply: true, manualRelease: true });
                holder.close = vi.fn();
                const successor = makePort({ chunkAnswers: 'later' });
                const controller = new AbortController();
                const first = loadChunkBank(holder, 'closed-holder', controller.signal);
                const settlements = [Promise.allSettled([first])];
                try {
                    await vi.waitFor(() => expect(chunkCount(holder)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT));
                    const second = loadChunkBank(successor, 'closed-successor');
                    settlements.push(Promise.allSettled([second]));
                    await vi.waitFor(() => expect(postedTypes(successor)).toContain('beginSample'));
                    expect(chunkCount(successor)).toBe(0);

                    controller.abort();
                    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
                    expect(chunkCount(successor)).toBe(0);
                    closeLevainPort(holder);

                    await vi.waitFor(() => expect(chunkCount(successor)).toBe(8));
                    await second;
                    expect(holder.close).toHaveBeenCalledTimes(1);
                    expect(successor.peakUnacknowledgedChunks()).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT);
                } finally {
                    holder.emit({ type: 'disposed' });
                    successor.emit({ type: 'disposed' });
                    await Promise.all(settlements);
                }
            }, 5000);

            it('holds stale queued chunks after the first refusal until the ordered release fence', async () => {
                const tally: ChunkTally = { unanswered: 0, peak: 0 };
                const refused = makePort({
                    chunkAnswers: 'queued',
                    refuseFirstQueuedChunk: true,
                    chunkTally: tally,
                });
                const successor = makePort({ chunkAnswers: 'now', chunkTally: tally });
                stubManyChunks();
                const first = loadChunkBank(refused, 'refused-first');
                void first.catch(() => {});
                await vi.waitFor(() => expect(chunkCount(refused)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT));
                const second = loadChunkBank(successor, 'refused-successor');
                try {
                    await vi.waitFor(() => expect(postedTypes(successor)).toContain('beginSample'));
                    expect(chunkCount(successor)).toBe(0);

                    refused.readNextWorkletMessage();
                    await expect(first).rejects.toThrow('first chunk refused');
                    expect(postedTypes(refused)).toContain('releaseRetiredBank');
                    expect(chunkCount(successor)).toBe(0);
                    expect(tally.unanswered).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT - 1);

                    for (let index = 1; index < LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT; index++) {
                        refused.readNextWorkletMessage();
                        expect(chunkCount(successor)).toBe(0);
                    }
                    expect(tally.unanswered).toBe(0);
                    refused.readNextWorkletMessage();
                    await second;
                    expect(chunkCount(successor)).toBe(8);
                    expect(tally.peak).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT);
                } finally {
                    refused.emit({ type: 'disposed' });
                    successor.emit({ type: 'disposed' });
                    await Promise.allSettled([first, second]);
                }
            }, 5000);

            it('settles the load when it is aborted while it waits for an acknowledgement', async () => {
                stubManyChunks();
                const port = makePort({ chunkAnswers: 'never' });
                const controller = new AbortController();
                const pending = load(port, controller.signal);
                void pending.catch(() => {});
                await vi.waitFor(() => {
                    expect(chunkCount(port)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT);
                });

                controller.abort();

                await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
                expect(postedTypes(port)).toContain('abortSampleBank');
                expect(postedTypes(port)).not.toContain('sealSample');
            }, 2000);
        });

        it('stops posting chunks once the load is aborted mid-sample, and never seals', async () => {
            stubLargeSample();
            const port = makePort();
            const controller = new AbortController();
            const forward = port.postMessage.getMockImplementation();
            if (!forward) {
                throw new Error('Expected the fake port to model the worklet');
            }
            let chunks = 0;
            port.postMessage.mockImplementation((message: unknown, transfer?: unknown) => {
                if (isRecord(message) && message.type === 'sampleChunk' && ++chunks === 2) {
                    controller.abort();
                }
                return Reflect.apply(forward, undefined, [message, transfer]);
            });

            await expect(load(port, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });

            const types = postedTypes(port);
            expect(types.filter((type) => type === 'sampleChunk')).toHaveLength(2);
            expect(types).not.toContain('sealSample');
            expect(types).not.toContain('commitSampleBank');
            expect(types).toContain('abortSampleBank');
        });
    });

    it('skips PCM upload when the worklet assigns this loader as a shared-bank follower', async () => {
        const port = makePort({ uploadRequired: false });

        await loadInstrumentFromManifest({
            manifestUrl: '/m.json',
            buildZoneTables,
            basePath: '/base',
            expectedInstrumentId: 'violin-1',
            nodePort: port,
        });

        for (const type of UPLOAD_TYPES) {
            expect(postedTypes(port)).not.toContain(type);
        }
        expect(postedTypes(port)).toContain('zoneDescriptorChunk');
        expect(postedTypes(port)).toContain('commitSampleBank');
    });

    describe('freeing the bank the commit displaced', () => {
        function load(port: FakePort): Promise<unknown> {
            return loadInstrumentFromManifest({
                manifestUrl: '/m.json',
                buildZoneTables,
                basePath: '/base',
                expectedInstrumentId: 'violin-1',
                nodePort: port,
            });
        }

        function releaseCount(port: FakePort): number {
            return postedTypes(port).filter((type) => type === 'releaseRetiredBank').length;
        }

        it('asks for one release step at a time, only after the commit is acknowledged, until the worklet reports done', async () => {
            const port = makePort({ releaseSteps: 3 });

            await load(port);

            await vi.waitFor(() => {
                expect(releaseCount(port)).toBe(3);
            });
            const types = postedTypes(port);
            expect(types.indexOf('releaseRetiredBank')).toBeGreaterThan(types.indexOf('commitSampleBank'));
            const begin = port.postMessage.mock.calls[0]?.[0] as { loadToken: number };
            const releases = port.postMessage.mock.calls
                .map(([message]) => message as { type: string; loadToken: number })
                .filter((message) => message.type === 'releaseRetiredBank');
            expect(releases.every((message) => message.loadToken === begin.loadToken)).toBe(true);
            // Done was reported: a late duplicate reply asks for nothing more.
            port.emit({ type: 'retiredBankReleased', loadToken: begin.loadToken, done: false });
            expect(releaseCount(port)).toBe(3);
        });

        it('asks for no release before the worklet has acknowledged the commit', async () => {
            const port = makePort({ autoComplete: false });
            const pending = load(port);

            await vi.waitFor(() => {
                expect(postedTypes(port)).toContain('commitSampleBank');
            });
            expect(releaseCount(port)).toBe(0);

            const buildMessage = port.postMessage.mock.calls
                .map(([message]) => message as { type: string; loadToken: number })
                .find((message) => message.type === 'commitSampleBank');
            port.emit({ type: 'sampleBankLoaded', loadToken: buildMessage!.loadToken });
            await pending;

            expect(releaseCount(port)).toBe(1);
        });

        function loadTokenOf(port: FakePort): number {
            const begin = port.postMessage.mock.calls
                .map(([message]) => message as { type: string; loadToken: number })
                .find((message) => message.type === 'beginSampleBank');
            return begin!.loadToken;
        }

        it('stops asking once the processor ends', async () => {
            const port = makePort({ manualRelease: true });
            await load(port);
            await vi.waitFor(() => {
                expect(releaseCount(port)).toBe(1);
            });

            port.emit({ type: 'disposed' });
            port.emit({ type: 'retiredBankReleased', loadToken: loadTokenOf(port), done: false });

            expect(releaseCount(port)).toBe(1);
        });

        it('ignores a release reply addressed to another load on the same port', async () => {
            const port = makePort({ manualRelease: true });
            await load(port);
            await vi.waitFor(() => {
                expect(releaseCount(port)).toBe(1);
            });
            const token = loadTokenOf(port);

            // Another load's loop asking for more, and another load finishing,
            // say nothing about this one.
            port.emit({ type: 'retiredBankReleased', loadToken: token + 100, done: false });
            port.emit({ type: 'retiredBankReleased', loadToken: token + 100, done: true });
            expect(releaseCount(port)).toBe(1);

            port.emit({ type: 'retiredBankReleased', loadToken: token, done: false });
            expect(releaseCount(port)).toBe(2);
        });

        it("posts a following load's beginSampleBank only once the previous bank is fully released", async () => {
            const port = makePort({ manualRelease: true });
            await load(port);
            await vi.waitFor(() => {
                expect(releaseCount(port)).toBe(1);
            });
            const first = loadTokenOf(port);
            const beginCount = (): number => postedTypes(port).filter((type) => type === 'beginSampleBank').length;

            const second = load(port);
            // Give the second load every chance to run past its decode.
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(beginCount()).toBe(1);

            port.emit({ type: 'retiredBankReleased', loadToken: first, done: false });
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(releaseCount(port)).toBe(2);
            expect(beginCount()).toBe(1);

            port.emit({ type: 'retiredBankReleased', loadToken: first, done: true });
            await vi.waitFor(() => {
                expect(beginCount()).toBe(2);
            });
            await second;
        });

        it('does not begin a load that was aborted while it waited for the previous release', async () => {
            const port = makePort({ manualRelease: true });
            await load(port);
            await vi.waitFor(() => {
                expect(releaseCount(port)).toBe(1);
            });
            const controller = new AbortController();

            const second = loadInstrumentFromManifest({
                manifestUrl: '/m.json',
                buildZoneTables,
                basePath: '/base',
                expectedInstrumentId: 'violin-1',
                nodePort: port,
                signal: controller.signal,
            });
            await new Promise((resolve) => setTimeout(resolve, 20));
            controller.abort();

            await expect(second).resolves.toBeUndefined();
            expect(postedTypes(port).filter((type) => type === 'beginSampleBank')).toHaveLength(1);
            expect(decodedBankResource.getDiagnostics().activeLeases).toBe(0);
        });

        function beginTokens(port: FakePort): number[] {
            const posted = port.postMessage.mock.calls.map(
                ([message]) => message as { type: string; loadToken: number }
            );
            const begins = posted.filter((message) => message.type === 'beginSampleBank');
            return begins.map((message) => message.loadToken);
        }

        const settle = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, 20));

        it('holds a following load behind an aborted load whose commit the worklet has not yet acknowledged', async () => {
            const port = makePort({ deferCommit: true, manualRelease: true });
            const controller = new AbortController();
            const first = loadInstrumentFromManifest({
                manifestUrl: '/m.json',
                buildZoneTables,
                basePath: '/base',
                expectedInstrumentId: 'violin-1',
                nodePort: port,
                signal: controller.signal,
            });
            await vi.waitFor(() => {
                expect(postedTypes(port)).toContain('commitSampleBank');
            });
            const [firstToken] = beginTokens(port);
            // The user switches instrument: the first load is aborted after its
            // commit was posted, and the next one starts at once.
            controller.abort();
            const second = load(port);
            await settle();
            expect(beginTokens(port)).toEqual([firstToken]);

            // The worklet acknowledges the first commit; its displaced bank is
            // still being freed, so the second load keeps waiting.
            port.emit({ type: 'sampleBankLoaded', loadToken: firstToken });
            await vi.waitFor(() => {
                expect(releaseCount(port)).toBe(1);
            });
            await settle();
            expect(beginTokens(port)).toEqual([firstToken]);

            port.emit({ type: 'retiredBankReleased', loadToken: firstToken, done: false });
            await settle();
            expect(beginTokens(port)).toEqual([firstToken]);

            port.emit({ type: 'retiredBankReleased', loadToken: firstToken, done: true });
            await vi.waitFor(() => {
                expect(beginTokens(port)).toHaveLength(2);
            });
            const secondToken = beginTokens(port)[1]!;
            port.emit({ type: 'sampleBankLoaded', loadToken: secondToken });
            await first;
            await second;
            expect(beginTokens(port)).toHaveLength(2);
        });

        it('keeps holding a load behind the release when a load queued before it is aborted', async () => {
            const port = makePort({ manualRelease: true });
            await load(port);
            await vi.waitFor(() => {
                expect(releaseCount(port)).toBe(1);
            });
            const [firstToken] = beginTokens(port);
            const controller = new AbortController();
            const middle = loadInstrumentFromManifest({
                manifestUrl: '/m.json',
                buildZoneTables,
                basePath: '/base',
                expectedInstrumentId: 'violin-1',
                nodePort: port,
                signal: controller.signal,
            });
            await settle();
            const last = load(port);
            await settle();
            controller.abort();
            await expect(middle).resolves.toBeUndefined();
            await settle();

            expect(beginTokens(port)).toEqual([firstToken]);

            port.emit({ type: 'retiredBankReleased', loadToken: firstToken, done: true });
            await vi.waitFor(() => {
                expect(beginTokens(port)).toHaveLength(2);
            });
            await last;
        });

        it('rejects a load waiting behind a release when the processor ends, and posts nothing', async () => {
            const port = makePort({ manualRelease: true });
            await load(port);
            await vi.waitFor(() => {
                expect(releaseCount(port)).toBe(1);
            });
            const second = load(port);
            await settle();

            port.emit({ type: 'error', message: 'wasm trap' });

            await expect(second).rejects.toThrow('Levain processor ended during sample-bank loading: wasm trap');
            expect(beginTokens(port)).toHaveLength(1);
            // A dead processor answers nothing, so a later load fails the same way.
            await expect(load(port)).rejects.toThrow('Levain processor ended during sample-bank loading: wasm trap');
            expect(beginTokens(port)).toHaveLength(1);
            expect(decodedBankResource.getDiagnostics().activeLeases).toBe(0);
        });

        it('rejects a load on a port whose processor faulted before any load registered, without hanging', async () => {
            const port = makePort({ faultedBeforeLoad: 'wasm trap' });

            await expect(load(port)).rejects.toThrow('Levain processor ended during sample-bank loading: wasm trap');

            expect(postedTypes(port)).toEqual(['beginSampleBank']);
            // The fault it learned from the answer ends every later load on the port at once.
            await expect(load(port)).rejects.toThrow('Levain processor ended during sample-bank loading: wasm trap');
            expect(postedTypes(port)).toEqual(['beginSampleBank']);
            expect(decodedBankResource.getDiagnostics().activeLeases).toBe(0);
        });

        describe('draining the bank a failed load staged', () => {
            it('drains a load that fails to commit one step at a time and holds the next begin until done', async () => {
                const port = makePort({ commitError: 'zone map rejected', manualRelease: true });

                await expect(load(port)).rejects.toThrow('zone map rejected');
                await vi.waitFor(() => {
                    expect(releaseCount(port)).toBe(1);
                });
                const [firstToken] = beginTokens(port);
                const types = postedTypes(port);
                expect(types.indexOf('releaseRetiredBank')).toBeGreaterThan(types.indexOf('commitSampleBank'));

                const second = load(port).catch((error: unknown) => error);
                await settle();
                expect(beginTokens(port)).toEqual([firstToken]);

                port.emit({ type: 'retiredBankReleased', loadToken: firstToken, done: false });
                await settle();
                expect(releaseCount(port)).toBe(2);
                expect(beginTokens(port)).toEqual([firstToken]);

                port.emit({ type: 'retiredBankReleased', loadToken: firstToken, done: true });
                await vi.waitFor(() => {
                    expect(beginTokens(port)).toHaveLength(2);
                });
                expect(await second).toMatchObject({ message: expect.stringContaining('zone map rejected') });
            });

            it('posts abort, release and the next begin in that order after a load is aborted mid-upload', async () => {
                const port = makePort({ manualRelease: true });
                const controller = new AbortController();
                const originalPostMessage = port.postMessage;
                port.postMessage = vi.fn((message: unknown) => {
                    originalPostMessage(message);
                    if (isRecord(message) && message.type === 'beginSampleBank') {
                        controller.abort();
                    }
                });
                const first = loadInstrumentFromManifest({
                    manifestUrl: '/m.json',
                    buildZoneTables,
                    basePath: '/base',
                    expectedInstrumentId: 'violin-1',
                    nodePort: port,
                    signal: controller.signal,
                });
                await expect(first).rejects.toMatchObject({ name: 'AbortError' });
                await vi.waitFor(() => {
                    expect(releaseCount(port)).toBe(1);
                });
                const [firstToken] = beginTokens(port);

                const second = load(port);
                await settle();
                expect(beginTokens(port)).toEqual([firstToken]);

                port.emit({ type: 'retiredBankReleased', loadToken: firstToken, done: true });
                await expect(second).resolves.toBeDefined();
                expect(
                    postedTypes(port).filter((type) => !UPLOAD_TYPES.includes(type) && type !== 'zoneDescriptorChunk')
                ).toEqual([
                    'beginSampleBank',
                    'abortSampleBank',
                    'releaseRetiredBank',
                    'beginSampleBank',
                    'reserveZoneTables',
                    'zoneTableChunk',
                    'zoneTableChunk',
                    'sealZoneTables',
                    'commitSampleBank',
                    'releaseRetiredBank',
                ]);
            });

            it.each(['disposed', 'error'] as const)(
                'rejects the next load without hanging when the failure was the processor ending (%s)',
                async (type) => {
                    const port = makePort({ autoComplete: false, manualRelease: true });
                    const first = load(port);
                    await vi.waitFor(() => {
                        expect(postedTypes(port)).toContain('commitSampleBank');
                    });
                    const second = load(port);
                    await settle();

                    port.emit({ type, message: 'gone' });

                    await expect(first).rejects.toThrow('Levain processor ended during sample-bank loading');
                    await expect(second).rejects.toThrow('Levain processor ended during sample-bank loading');
                    expect(releaseCount(port)).toBe(0);
                    expect(beginTokens(port)).toHaveLength(1);
                    await expect(load(port)).rejects.toThrow('Levain processor ended during sample-bank loading');
                    expect(decodedBankResource.getDiagnostics().activeLeases).toBe(0);
                }
            );
        });
    });

    it('rejects when the worklet cannot commit the staged bank', async () => {
        const port = makePort({ commitError: 'zone map rejected' });

        await expect(
            loadInstrumentFromManifest({
                manifestUrl: '/m.json',
                buildZoneTables,
                basePath: '/base',
                expectedInstrumentId: 'violin-1',
                nodePort: port,
            })
        ).rejects.toThrow('zone map rejected');
        expect(decodedBankResource.getDiagnostics().activeLeases).toBe(0);
    });

    it('rejects a pending commit and its queued successor when the owner closes the port', async () => {
        const port = makePort({ autoComplete: false });
        port.close = vi.fn();
        const load = (): Promise<unknown> =>
            loadInstrumentFromManifest({
                manifestUrl: '/m.json',
                buildZoneTables,
                basePath: '/base',
                expectedInstrumentId: 'violin-1',
                nodePort: port,
            });
        const first = load();
        const settlements = [Promise.allSettled([first])];
        try {
            await vi.waitFor(() => expect(postedTypes(port)).toContain('commitSampleBank'));
            const second = load();
            settlements.push(Promise.allSettled([second]));
            await vi.waitFor(() => expect(decodedBankResource.getDiagnostics().activeLeases).toBe(2));
            expect(postedTypes(port).filter((type) => type === 'beginSampleBank')).toHaveLength(1);
            closeLevainPort(port);
            await expect(first).rejects.toThrow('Levain processor ended during sample-bank loading: port closed');
            await expect(second).rejects.toThrow('Levain processor ended during sample-bank loading: port closed');
            const count = port.postMessage.mock.calls.length;
            await expect(load()).rejects.toThrow('Levain processor ended during sample-bank loading: port closed');
            expect(port.postMessage).toHaveBeenCalledTimes(count);
        } finally {
            port.emit({ type: 'disposed' });
            await Promise.all(settlements);
        }
    });

    it('does not resolve before the worklet acknowledges the committed bank', async () => {
        const port = makePort({ autoComplete: false });
        let settled = false;
        const pending = loadInstrumentFromManifest({
            manifestUrl: '/m.json',
            buildZoneTables,
            basePath: '/base',
            expectedInstrumentId: 'violin-1',
            nodePort: port,
        }).then(() => {
            settled = true;
            return undefined;
        });

        await vi.waitFor(() => {
            expect(postedTypes(port)).toContain('commitSampleBank');
        });
        expect(settled).toBe(false);
        expect(decodedBankResource.getDiagnostics().activeLeases).toBe(1);
        const buildMessage: unknown = port.postMessage.mock.calls.find(([message]) => {
            return isRecord(message) && message.type === 'commitSampleBank';
        })?.[0];
        if (!isRecord(buildMessage) || typeof buildMessage.loadToken !== 'number') {
            throw new Error('Expected a commitSampleBank message');
        }
        port.emit({ type: 'sampleBankLoaded', loadToken: buildMessage.loadToken });

        await pending;
        expect(settled).toBe(true);
        expect(decodedBankResource.getDiagnostics().activeLeases).toBe(0);
    });

    it('rejects as a shared-bank owner ending when the worklet fails a committed follower because its owner ended', async () => {
        const port = makePort({ autoComplete: false });
        const pending = loadInstrumentFromManifest({
            manifestUrl: '/m.json',
            buildZoneTables,
            basePath: '/base',
            expectedInstrumentId: 'violin-1',
            nodePort: port,
        });
        void pending.catch(() => {});

        await vi.waitFor(() => {
            expect(postedTypes(port)).toContain('commitSampleBank');
        });
        const loadToken = postedMessages(port)[0]?.loadToken;

        port.emit({ type: 'sampleBankError', loadToken, message: 'owner gone', ownerEnded: true });

        const rejection: unknown = await pending.catch((error: unknown) => error);
        expect(isSharedBankOwnerEndedError(rejection)).toBe(true);
        expect(rejection).toMatchObject({ message: 'Levain sample-bank load failed: owner gone' });
    });

    it('rejects as a failure of its own, not a shared-bank owner ending, when a committed load gets a refusal that names no ended owner', async () => {
        const port = makePort({ autoComplete: false });
        const pending = loadInstrumentFromManifest({
            manifestUrl: '/m.json',
            buildZoneTables,
            basePath: '/base',
            expectedInstrumentId: 'violin-1',
            nodePort: port,
        });
        void pending.catch(() => {});

        await vi.waitFor(() => {
            expect(postedTypes(port)).toContain('commitSampleBank');
        });
        const loadToken = postedMessages(port)[0]?.loadToken;

        port.emit({ type: 'sampleBankError', loadToken, message: 'attach refused' });

        const rejection: unknown = await pending.catch((error: unknown) => error);
        expect(rejection).toBeInstanceOf(Error);
        expect(isSharedBankOwnerEndedError(rejection)).toBe(false);
        expect(rejection).toMatchObject({ message: 'Levain sample-bank load failed: attach refused' });
    });

    it('aborts the active worklet transaction while waiting for its commit acknowledgement', async () => {
        // The token is still pending on this fake port when the abort lands
        // (commitSampleBank has not committed — `autoComplete: false`), so the
        // port answers `abortSampleBank` with `sampleBankError` the way the
        // real processor's matched abort does; the promise settles from that
        // answer rather than from an immediate local rejection.
        const port = makePort({ autoComplete: false });
        const controller = new AbortController();
        const pending = loadInstrumentFromManifest({
            manifestUrl: '/m.json',
            buildZoneTables,
            basePath: '/base',
            expectedInstrumentId: 'violin-1',
            nodePort: port,
            signal: controller.signal,
        });
        await vi.waitFor(() => {
            expect(postedTypes(port)).toContain('commitSampleBank');
        });

        controller.abort();

        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        expect(postedTypes(port)).toContain('abortSampleBank');
        expect(decodedBankResource.getDiagnostics().activeLeases).toBe(0);
    });

    it('rejects with the abort reason when the abort lands before commitSampleBank is posted, needing no worklet reply', async () => {
        // `silenceAbortReply` proves this settles from the abort itself:
        // `markZoneMapPosted` has not run yet (it only runs right after
        // `commitSampleBank` is posted), so `onAbort` must reject locally rather
        // than wait for a worklet answer that never comes.
        const port = makePort({ autoComplete: false, silenceAbortReply: true });
        const controller = new AbortController();
        const originalPostMessage = port.postMessage;
        port.postMessage = vi.fn((message: unknown) => {
            originalPostMessage(message);
            if (isRecord(message) && message.type === 'beginSampleBank') {
                controller.abort();
            }
        });

        const pending = loadInstrumentFromManifest({
            manifestUrl: '/m.json',
            buildZoneTables,
            basePath: '/base',
            expectedInstrumentId: 'violin-1',
            nodePort: port,
            signal: controller.signal,
        });

        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
        expect(postedTypes(port)).not.toContain('commitSampleBank');
    });

    describe('an abort after commitSampleBank defers to the worklet', () => {
        it('resolves with the committed bank when the worklet already committed before the abort lands', async () => {
            const twoMicManifest = {
                ...MANIFEST,
                micPositions: ['close', 'room'],
                articulations: [
                    {
                        ...MANIFEST.articulations[0],
                        zones: [
                            { ...MANIFEST.articulations[0]!.zones[0], file: 'a.wav', micId: 0 },
                            { ...MANIFEST.articulations[0]!.zones[0], file: 'b.wav', micId: 1 },
                        ],
                    },
                ],
            };
            vi.stubGlobal(
                'fetch',
                vi.fn().mockResolvedValue({
                    ok: true,
                    status: 200,
                    json: () => Promise.resolve(twoMicManifest),
                })
            );
            // `deferCommit` clears the port's pending token synchronously on
            // `commitSampleBank` (as the real processor's commit does) but leaves
            // the terminal `sampleBankLoaded` reply for this test to deliver,
            // so the abort-vs-reply race is driven deterministically instead
            // of by timer ordering.
            const port = makePort({ deferCommit: true });
            const controller = new AbortController();
            const pending = loadInstrumentFromManifest({
                manifestUrl: '/m.json',
                buildZoneTables,
                basePath: '/base',
                expectedInstrumentId: 'violin-1',
                nodePort: port,
                signal: controller.signal,
            });
            await vi.waitFor(() => {
                expect(postedTypes(port)).toContain('commitSampleBank');
            });
            const buildMessage: unknown = port.postMessage.mock.calls.find(([message]) => {
                return isRecord(message) && message.type === 'commitSampleBank';
            })?.[0];
            if (!isRecord(buildMessage) || typeof buildMessage.loadToken !== 'number') {
                throw new Error('Expected a commitSampleBank message');
            }

            controller.abort();
            // The token was already cleared by the commit above, so the
            // abort's `abortSampleBank` finds no match and gets no answer —
            // only the worklet's own delayed reply below may settle this.
            expect(postedTypes(port)).toContain('abortSampleBank');

            port.emit({ type: 'sampleBankLoaded', loadToken: buildMessage.loadToken });

            const bank = await pending;
            expect(bank?.micPositions).toEqual(['close', 'room']);
        });

        // "abort after commitSampleBank while the fake worklet has not committed;
        // it answers the abort with sampleBankError → rejects with the abort
        // reason" is the same scenario the pre-existing
        // 'aborts the active worklet transaction while waiting for its commit
        // acknowledgement' test above already covers — its sequence didn't
        // change, only `makePort`'s abort handling gained the answer that now
        // drives its rejection.

        it.each(['disposed', 'error'] as const)(
            'rejects without a pending promise when the worklet reports %s after the abort',
            async (type) => {
                // `silenceAbortReply` keeps the port from also answering the
                // abort itself with `sampleBankError` (that race is already
                // covered above) — the load must settle only from `type`.
                const port = makePort({ autoComplete: false, silenceAbortReply: true });
                const controller = new AbortController();
                const pending = loadInstrumentFromManifest({
                    manifestUrl: '/m.json',
                    buildZoneTables,
                    basePath: '/base',
                    expectedInstrumentId: 'violin-1',
                    nodePort: port,
                    signal: controller.signal,
                });
                await vi.waitFor(() => {
                    expect(postedTypes(port)).toContain('commitSampleBank');
                });

                controller.abort();
                port.emit({ type });

                await expect(pending).rejects.toThrow();
            }
        );
    });

    it('hydrates two concurrent instances from one manifest fetch and one decoded sample', async () => {
        const firstPort = makePort();
        const secondPort = makePort();

        await Promise.all([
            loadInstrumentFromManifest({
                manifestUrl: '/m.json',
                buildZoneTables,
                basePath: '/base',
                expectedInstrumentId: 'violin-1',
                nodePort: firstPort,
            }),
            loadInstrumentFromManifest({
                manifestUrl: '/m.json',
                buildZoneTables,
                basePath: '/base',
                expectedInstrumentId: 'violin-1',
                nodePort: secondPort,
            }),
        ]);

        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fetchAndDecode).toHaveBeenCalledTimes(1);
        const firstSample = firstPort.postMessage.mock.calls.find(([message]) => {
            return (message as { type: string }).type === 'sampleChunk';
        });
        const secondSample = secondPort.postMessage.mock.calls.find(([message]) => {
            return (message as { type: string }).type === 'sampleChunk';
        });
        expect(firstSample?.[0]).toMatchObject({ type: 'sampleChunk', sampleId: 0 });
        expect(secondSample?.[0]).toMatchObject({ type: 'sampleChunk', sampleId: 0 });
        // Each port gets its own copy of the one decoded sample's PCM: a chunk
        // is transferred, so two ports cannot be handed the same buffer.
        expect(getPostedSampleData(firstSample)).toEqual(getPostedSampleData(secondSample));
        expect(getPostedSampleData(firstSample).buffer).not.toBe(getPostedSampleData(secondSample).buffer);
        const firstBegin = firstPort.postMessage.mock.calls.find(([message]) => {
            return (message as { type: string }).type === 'beginSampleBank';
        });
        const secondBegin = secondPort.postMessage.mock.calls.find(([message]) => {
            return (message as { type: string }).type === 'beginSampleBank';
        });
        const firstBeginMessage: unknown = firstBegin?.[0];
        expect(
            isRecord(firstBeginMessage) &&
                firstBeginMessage.type === 'beginSampleBank' &&
                typeof firstBeginMessage.bankKey === 'string'
        ).toBe(true);
        const secondBeginMessage: unknown = secondBegin?.[0];
        expect(
            isRecord(secondBeginMessage) &&
                secondBeginMessage.type === 'beginSampleBank' &&
                secondBeginMessage.bankKey === (firstBeginMessage as Record<string, unknown>).bankKey &&
                secondBeginMessage.instrumentId === 'violin-1' &&
                secondBeginMessage.loadToken !== (firstBeginMessage as Record<string, unknown>).loadToken
        ).toBe(true);
    });

    it('ignores a sampleBankError addressed to a different load sharing the same port', async () => {
        // Loads on one device's single port share its messages, each with its
        // own `loadToken`, and a later load only begins once the earlier one is
        // over, so the foreign token here is one an earlier or later load of
        // the same port would carry. `onMessage`'s
        // `message.loadToken !== loadToken` guard is what a foreign token's
        // `sampleBankError` must fail before it can reject the wrong load.
        const port = makePort({ autoComplete: false });
        const first = loadInstrumentFromManifest({
            manifestUrl: '/m.json',
            buildZoneTables,
            basePath: '/base',
            expectedInstrumentId: 'violin-1',
            nodePort: port,
        });

        await vi.waitFor(() => {
            expect(postedTypes(port)).toContain('commitSampleBank');
        });
        const beginCall = port.postMessage.mock.calls.find(
            ([message]) => isRecord(message) && message.type === 'beginSampleBank'
        );
        const beginMessage: unknown = beginCall?.[0];
        if (!isRecord(beginMessage) || typeof beginMessage.loadToken !== 'number') {
            throw new Error('Expected a beginSampleBank message');
        }
        const firstToken = beginMessage.loadToken;

        let firstSettled = false;
        void first.then(
            () => {
                firstSettled = true;
            },
            () => {
                firstSettled = true;
            }
        );

        // Addressed to another load's token; the first must stay pending.
        port.emit({ type: 'sampleBankError', loadToken: firstToken + 1000, message: 'unrelated failure' });
        await Promise.resolve();
        await Promise.resolve();
        expect(firstSettled).toBe(false);

        // Answer the first's own token so nothing is left pending.
        port.emit({ type: 'sampleBankLoaded', loadToken: firstToken });
        await expect(first).resolves.toBeDefined();
    });

    it('rejects mismatched bank identity before decoding or mutating the worklet', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValue({
                ok: true,
                status: 200,
                json: () => Promise.resolve({ ...MANIFEST, instrumentId: 'cello' }),
            })
        );
        const port = makePort();

        await expect(
            loadInstrumentFromManifest({
                manifestUrl: '/m.json',
                buildZoneTables,
                basePath: '/base',
                expectedInstrumentId: 'violin-1',
                nodePort: port,
            })
        ).rejects.toThrow('Levain manifest instrument cello does not match requested violin-1');

        expect(fetchAndDecode).not.toHaveBeenCalled();
        expect(port.postMessage).not.toHaveBeenCalled();
    });

    it('does not mutate the worklet when any required sample fails', async () => {
        vi.mocked(fetchAndDecode).mockRejectedValueOnce(new Error('decode failed'));
        const port = makePort();

        await expect(
            loadInstrumentFromManifest({
                manifestUrl: '/m.json',
                buildZoneTables,
                basePath: '/base',
                expectedInstrumentId: 'violin-1',
                nodePort: port,
            })
        ).rejects.toThrow('decode failed');

        expect(port.postMessage).not.toHaveBeenCalled();
    });

    it('rejects a bank with no playable zones before mutating the worklet', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValue({
                ok: true,
                status: 200,
                json: () => Promise.resolve({ ...MANIFEST, articulations: [] }),
            })
        );
        const port = makePort();

        await expect(
            loadInstrumentFromManifest({
                manifestUrl: '/m.json',
                buildZoneTables,
                basePath: '/base',
                expectedInstrumentId: 'violin-1',
                nodePort: port,
            })
        ).rejects.toThrow('must contain at least one articulation');

        expect(port.postMessage).not.toHaveBeenCalled();
    });

    describe('fix 2 — an aborted (superseded) load never writes the worklet zone map', () => {
        it('does not clear zones when aborted right after the manifest fetch', async () => {
            const controller = new AbortController();
            // Abort as soon as the manifest is requested, before zones are cleared.
            vi.stubGlobal(
                'fetch',
                vi.fn().mockImplementation(() => {
                    controller.abort();
                    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(MANIFEST) });
                })
            );
            const port = makePort();

            await loadInstrumentFromManifest({
                manifestUrl: '/m.json',
                buildZoneTables,
                basePath: '/base',
                expectedInstrumentId: 'violin-1',
                nodePort: port,
                signal: controller.signal,
            });

            const types = postedTypes(port);
            expect(types).not.toContain('beginSampleBank');
            expect(types).not.toContain('commitSampleBank');
        });

        it('rejects a sole consumer when its port closes during manifest acquisition', async () => {
            const response = Promise.withResolvers<Response>();
            const fetchMock = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) => response.promise);
            vi.stubGlobal('fetch', fetchMock);
            const port = makePort();
            port.close = vi.fn();
            const pending = loadInstrumentFromManifest({
                manifestUrl: '/m.json',
                buildZoneTables,
                basePath: '/base',
                expectedInstrumentId: 'violin-1',
                nodePort: port,
            });
            const settled = Promise.allSettled([pending]);
            try {
                await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
                const requestSignal = fetchMock.mock.calls[0]?.[1]?.signal;
                expect(requestSignal).toBeInstanceOf(AbortSignal);
                closeLevainPort(port);
                expect(requestSignal?.aborted).toBe(true);
                await expect(pending).rejects.toThrow('port closed');
                expect(port.postMessage).not.toHaveBeenCalled();
            } finally {
                response.resolve({ ok: true, status: 200, json: () => Promise.resolve(MANIFEST) } as Response);
                await settled;
            }
        });

        it('keeps a shared manifest acquisition alive for the healthy consumer when another port closes', async () => {
            const response = Promise.withResolvers<Response>();
            const fetchMock = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) => response.promise);
            vi.stubGlobal('fetch', fetchMock);
            const acquire = vi.spyOn(decodedBankResource, 'acquire');
            const closed = makePort();
            closed.close = vi.fn();
            const healthy = makePort();
            const load = (nodePort: MessagePort): Promise<unknown> =>
                loadInstrumentFromManifest({
                    manifestUrl: '/m.json',
                    buildZoneTables,
                    basePath: '/base',
                    expectedInstrumentId: 'violin-1',
                    nodePort,
                });
            const first = load(closed);
            const firstSettled = Promise.allSettled([first]);
            const second = load(healthy);
            const secondSettled = Promise.allSettled([second]);
            try {
                await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(2));
                expect(fetchMock).toHaveBeenCalledTimes(1);
                const requestSignal = fetchMock.mock.calls[0]?.[1]?.signal;
                expect(requestSignal).toBeInstanceOf(AbortSignal);
                closeLevainPort(closed);
                expect(requestSignal?.aborted).toBe(false);
                await expect(first).rejects.toThrow('port closed');
                response.resolve({ ok: true, status: 200, json: () => Promise.resolve(MANIFEST) } as Response);
                await expect(second).resolves.toBeDefined();
                expect(postedTypes(healthy)).toContain('commitSampleBank');
                expect(closed.postMessage).not.toHaveBeenCalled();
            } finally {
                response.resolve({ ok: true, status: 200, json: () => Promise.resolve(MANIFEST) } as Response);
                closed.emit({ type: 'disposed' });
                healthy.emit({ type: 'disposed' });
                await Promise.all([firstSettled, secondSettled]);
                acquire.mockRestore();
            }
        });

        it('does not let one consumer signal abort the shared manifest fetch', async () => {
            const controller = new AbortController();
            const fetchMock = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) =>
                Promise.resolve({
                    ok: true,
                    status: 200,
                    json: () => Promise.resolve(MANIFEST),
                })
            );
            vi.stubGlobal('fetch', fetchMock);
            const port = makePort();

            await loadInstrumentFromManifest({
                manifestUrl: '/m.json',
                buildZoneTables,
                basePath: '/base',
                expectedInstrumentId: 'violin-1',
                nodePort: port,
                signal: controller.signal,
            });

            expect(fetchMock).toHaveBeenCalledTimes(1);
            const request = fetchMock.mock.calls[0];
            expect(request?.[0]).toBe('/m.json');
            expect(request?.[1]?.signal).toBeInstanceOf(AbortSignal);
            expect(request?.[1]?.signal).not.toBe(controller.signal);
        });
    });

    describe('staging the zone tables', () => {
        it('bounds unacknowledged descriptor chunks and advances only on matching acknowledgement', async () => {
            const zones = Array.from({ length: 4096 }, () => ({
                ...MANIFEST.articulations[0]!.zones[0]!,
                loKey: 60,
                hiKey: 60,
                loVel: 0,
                hiVel: 0,
            }));
            vi.stubGlobal(
                'fetch',
                vi.fn().mockResolvedValue({
                    ok: true,
                    status: 200,
                    json: () =>
                        Promise.resolve({ ...MANIFEST, articulations: [{ ...MANIFEST.articulations[0], zones }] }),
                })
            );
            const port = makePort({ holdDescriptors: true });
            const controller = new AbortController();
            const loading = loadInstrumentFromManifest({
                manifestUrl: '/m.json',
                buildZoneTables,
                basePath: '/base',
                expectedInstrumentId: 'violin-1',
                nodePort: port,
                signal: controller.signal,
            });
            const settled = Promise.allSettled([loading]);
            try {
                await vi.waitFor(() =>
                    expect(postedTypes(port).filter((type) => type === 'zoneDescriptorChunk')).toHaveLength(
                        LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT
                    )
                );
                const chunks = () => postedMessages(port).filter((message) => message.type === 'zoneDescriptorChunk');
                expect(chunks().every((chunk) => (chunk.descriptors as unknown[]).length <= 64)).toBe(true);
                const token = chunks()[0]!.loadToken;
                port.emit({ type: 'zoneDescriptorChunkWritten', loadToken: -1, start: 0 });
                await pause(10);
                expect(chunks()).toHaveLength(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT);
                port.emit({ type: 'zoneDescriptorChunkWritten', loadToken: token, start: 0 });
                await vi.waitFor(() => expect(chunks()).toHaveLength(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT + 1));
                port.emit({ type: 'zoneDescriptorChunkWritten', loadToken: token, start: 0 });
                await pause(10);
                expect(chunks()).toHaveLength(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT + 1);
                expect(postedTypes(port)).not.toContain('reserveZoneTables');
            } finally {
                controller.abort();
                port.emit({ type: 'disposed' });
                await settled;
            }
            const next = makePort();
            await expect(
                loadInstrumentFromManifest({
                    manifestUrl: '/m.json',
                    buildZoneTables,
                    basePath: '/base',
                    expectedInstrumentId: 'violin-1',
                    nodePort: next,
                })
            ).resolves.toBeDefined();
            expect(postedTypes(next)).toContain('commitSampleBank');
        });

        /** Every table chunk the port saw, in order. */
        function tableChunks(port: FakePort): { table: string; start: number; data: Uint32Array }[] {
            return postedMessages(port)
                .filter((message) => message.type === 'zoneTableChunk')
                .map((message) => ({
                    table: message.table as string,
                    start: message.start as number,
                    data: message.data as Uint32Array,
                }));
        }

        function reassembled(port: FakePort, table: 'lut' | 'arena'): number[] {
            return tableChunks(port)
                .filter((chunk) => chunk.table === table)
                .flatMap((chunk) => [...chunk.data]);
        }

        it('hands the builder every zone as its addZone numbers it, and stages its tables before the commit', async () => {
            const port = makePort();

            await loadInstrumentFromManifest({
                manifestUrl: '/m.json',
                buildZoneTables,
                basePath: '/base',
                expectedInstrumentId: 'violin-1',
                nodePort: port,
            });

            const zoneIds = postedDescriptors(port).map((message) => message.zoneId);
            expect(buildZoneTables).toHaveBeenCalledTimes(1);
            const [request] = buildZoneTables.mock.calls[0]!;
            expect(request).toEqual({
                zones: [{ zoneId: 0, articulationId: 0, micId: 0, loKey: 0, hiKey: 127, loVel: 0, hiVel: 127 }],
                numArticulations: 1,
                numMics: 1,
            });
            expect(request.zones.map((zone) => zone.zoneId)).toEqual(zoneIds);
            const types = postedTypes(port).filter((type) => type !== 'releaseRetiredBank');
            expect(types.slice(types.indexOf('reserveZoneTables'))).toEqual([
                'reserveZoneTables',
                'zoneTableChunk',
                'zoneTableChunk',
                'sealZoneTables',
                'commitSampleBank',
            ]);
            expect(types.lastIndexOf('zoneDescriptorChunk')).toBeLessThan(types.indexOf('reserveZoneTables'));
            const reserve = postedMessages(port).find((message) => message.type === 'reserveZoneTables');
            expect(reserve).toMatchObject({ numArticulations: 1, numMics: 1, lutEntries: 2_048, arenaEntries: 1 });
        });

        it('posts the largest bank in transferred chunks of at most one chunk that reassemble to the builder tables', async () => {
            const lut = Uint32Array.from({ length: 28 * 8 * 128 * 16 * 2 }, (_, index) => index * 7);
            const arena = Uint32Array.from({ length: 3 * LEVAIN_ZONE_TABLE_CHUNK_ENTRIES + 11 }, (_, index) => index);
            buildZoneTables.mockResolvedValueOnce({ lut, arena });
            const port = makePort({ chunkAnswers: 'later' });

            await loadInstrumentFromManifest({
                manifestUrl: '/m.json',
                buildZoneTables,
                basePath: '/base',
                expectedInstrumentId: 'violin-1',
                nodePort: port,
            });

            const chunks = tableChunks(port);
            const entries = chunks.map((chunk) => (chunk.table === 'lut' ? chunk.data.length / 2 : chunk.data.length));
            expect(Math.max(...entries)).toBe(LEVAIN_ZONE_TABLE_CHUNK_ENTRIES);
            expect(chunks).toHaveLength(lut.length / 2 / LEVAIN_ZONE_TABLE_CHUNK_ENTRIES + 4);
            expect(reassembled(port, 'lut')).toEqual([...lut]);
            expect(reassembled(port, 'arena')).toEqual([...arena]);
            let lutStart = 0;
            let arenaStart = 0;
            for (const chunk of chunks) {
                if (chunk.table === 'lut') {
                    expect(chunk.start).toBe(lutStart);
                    lutStart += chunk.data.length / 2;
                } else {
                    expect(chunk.start).toBe(arenaStart);
                    arenaStart += chunk.data.length;
                }
            }
            const transfers = port.postMessage.mock.calls.filter(
                ([message]) => (message as { type: string }).type === 'zoneTableChunk'
            );
            for (const [message, transfer] of transfers) {
                const data = (message as { data: Uint32Array }).data;
                expect(transfer).toEqual([data.buffer]);
                expect(data.buffer).not.toBe(lut.buffer);
            }
            expect(port.peakUnacknowledgedChunks()).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT);
        });

        it('stages the tables on a load that uploads no PCM, as a follower or ready processor does', async () => {
            const port = makePort({ uploadRequired: false });

            await loadInstrumentFromManifest({
                manifestUrl: '/m.json',
                buildZoneTables,
                basePath: '/base',
                expectedInstrumentId: 'violin-1',
                nodePort: port,
            });

            const types = postedTypes(port);
            expect(types).not.toContain('sampleChunk');
            expect(types.filter((type) => type === 'zoneTableChunk')).toHaveLength(2);
            expect(types).toContain('sealZoneTables');
        });

        it('rejects the load when the builder fails, without hanging, committing or building elsewhere', async () => {
            buildZoneTables.mockRejectedValueOnce(new Error('Levain zone-table worker failed: it crashed'));
            const port = makePort();

            await expect(
                loadInstrumentFromManifest({
                    manifestUrl: '/m.json',
                    buildZoneTables,
                    basePath: '/base',
                    expectedInstrumentId: 'violin-1',
                    nodePort: port,
                })
            ).rejects.toThrow('Levain zone-table worker failed: it crashed');

            const types = postedTypes(port);
            expect(types).not.toContain('reserveZoneTables');
            expect(types).not.toContain('commitSampleBank');
            expect(types.indexOf('abortSampleBank')).toBeGreaterThan(types.indexOf('addZone'));
            await vi.waitFor(() => {
                expect(postedTypes(port)).toContain('releaseRetiredBank');
            });
        });

        it('stops waiting for the builder at once on an abort, and tells the builder to stop', async () => {
            const building = Promise.withResolvers<{ lut: Uint32Array; arena: Uint32Array }>();
            buildZoneTables.mockReturnValueOnce(building.promise);
            const port = makePort();
            const controller = new AbortController();
            const reason = new Error('superseded');

            const pending = loadInstrumentFromManifest({
                manifestUrl: '/m.json',
                buildZoneTables,
                basePath: '/base',
                expectedInstrumentId: 'violin-1',
                nodePort: port,
                signal: controller.signal,
            });
            await vi.waitFor(() => {
                expect(buildZoneTables).toHaveBeenCalledTimes(1);
            });
            const builderSignal = buildZoneTables.mock.calls[0]![1];
            expect(builderSignal?.aborted).toBe(false);
            controller.abort(reason);

            await expect(pending).rejects.toBe(reason);
            expect(builderSignal?.reason).toBe(reason);
            expect(postedTypes(port)).not.toContain('reserveZoneTables');
            expect(postedTypes(port)).toContain('abortSampleBank');
        });

        it('hands the builder each zone of a bank of several articulations and mics with the ids and ranges its addZone carries', async () => {
            const zone = (file: string, span: Record<string, number>): Record<string, unknown> => ({
                ...MANIFEST.articulations[0]!.zones[0]!,
                file,
                ...span,
            });
            const manifest = {
                ...MANIFEST,
                micPositions: ['close', 'decca-tree', 'room'],
                articulations: [
                    {
                        type: 'sustain',
                        id: 0,
                        zones: [
                            zone('sus-close.wav', {
                                micId: 0,
                                rootNote: 48,
                                loKey: 36,
                                hiKey: 59,
                                loVel: 0,
                                hiVel: 63,
                            }),
                            zone('sus-room.wav', {
                                micId: 2,
                                rootNote: 72,
                                loKey: 60,
                                hiKey: 84,
                                loVel: 64,
                                hiVel: 127,
                            }),
                        ],
                    },
                    {
                        type: 'spiccato',
                        id: 7,
                        zones: [
                            zone('spic-tree.wav', {
                                micId: 1,
                                rootNote: 50,
                                loKey: 40,
                                hiKey: 52,
                                loVel: 16,
                                hiVel: 95,
                            }),
                            zone('spic-room.wav', {
                                micId: 2,
                                rootNote: 64,
                                loKey: 53,
                                hiKey: 70,
                                loVel: 96,
                                hiVel: 127,
                            }),
                        ],
                    },
                    {
                        type: 'pizzicato',
                        id: 10,
                        zones: [
                            zone('pizz-close.wav', {
                                micId: 0,
                                rootNote: 45,
                                loKey: 30,
                                hiKey: 47,
                                loVel: 32,
                                hiVel: 111,
                            }),
                            zone('pizz-tree.wav', {
                                micId: 1,
                                rootNote: 67,
                                loKey: 61,
                                hiKey: 77,
                                loVel: 0,
                                hiVel: 31,
                            }),
                        ],
                    },
                ],
            };
            vi.stubGlobal(
                'fetch',
                vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve(manifest) })
            );
            const port = makePort();

            await loadInstrumentFromManifest({
                manifestUrl: '/m.json',
                buildZoneTables,
                basePath: '/spans',
                expectedInstrumentId: 'violin-1',
                nodePort: port,
            });

            const addZoneSpans = postedDescriptors(port).map(
                ({ zoneId, articulationId, micId, loKey, hiKey, loVel, hiVel }) => ({
                    zoneId,
                    articulationId,
                    micId,
                    loKey,
                    hiKey,
                    loVel,
                    hiVel,
                })
            );
            expect(addZoneSpans.map(({ zoneId, articulationId, micId }) => [zoneId, articulationId, micId])).toEqual([
                [0, 0, 0],
                [1, 0, 2],
                [2, 7, 1],
                [3, 7, 2],
                [4, 10, 0],
                [5, 10, 1],
            ]);
            expect(buildZoneTables).toHaveBeenCalledTimes(1);
            const [request] = buildZoneTables.mock.calls[0]!;
            expect(request.zones).toEqual(addZoneSpans);
            expect(request).toMatchObject({ numArticulations: 11, numMics: 3 });
        });

        it('reserves the tables of a bank whose articulation count differs from its mic count at both dimensions', async () => {
            const zone = (file: string, micId: number): Record<string, unknown> => ({
                ...MANIFEST.articulations[0]!.zones[0]!,
                file,
                micId,
            });
            const manifest = {
                ...MANIFEST,
                micPositions: ['close', 'room'],
                articulations: [
                    { type: 'sustain', id: 0, zones: [zone('sus-close.wav', 0), zone('sus-room.wav', 1)] },
                    { type: 'spiccato', id: 7, zones: [zone('spic-close.wav', 0), zone('spic-room.wav', 1)] },
                ],
            };
            vi.stubGlobal(
                'fetch',
                vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve(manifest) })
            );
            const port = makePort();

            await loadInstrumentFromManifest({
                manifestUrl: '/m.json',
                buildZoneTables,
                basePath: '/dimensions',
                expectedInstrumentId: 'violin-1',
                nodePort: port,
            });

            const reserve = postedMessages(port).find((message) => message.type === 'reserveZoneTables');
            // Ids 0 and 7 span eight articulations; the fake builder sizes the LUT 8 x 2 x 128 x 16 entries.
            expect(reserve).toMatchObject({ numArticulations: 8, numMics: 2, lutEntries: 32_768, arenaEntries: 4 });
        });

        describe('a load that uploads no PCM, ended while its builder works', () => {
            /** A follower or ready load of its own bank: it posts no chunk before its tables. */
            function loadWithoutPcm(port: FakePort, name: string, signal?: AbortSignal): Promise<unknown> {
                return loadInstrumentFromManifest({
                    manifestUrl: '/m.json',
                    buildZoneTables,
                    basePath: `/${name}`,
                    expectedInstrumentId: 'violin-1',
                    nodePort: port,
                    signal,
                });
            }

            /** Tables of more chunks than the in-flight budget: six LUT chunks and one arena chunk. */
            function tablesOfManyChunks(): { lut: Uint32Array; arena: Uint32Array } {
                return { lut: new Uint32Array(6 * 2 * LEVAIN_ZONE_TABLE_CHUNK_ENTRIES), arena: new Uint32Array(1) };
            }

            function tableChunkCount(port: FakePort): number {
                return postedTypes(port).filter((type) => type === 'zoneTableChunk').length;
            }

            type HeldLoad = {
                building: PromiseWithResolvers<{ lut: Uint32Array; arena: Uint32Array }>;
                port: FakePort;
                pending: Promise<unknown>;
                loadToken: unknown;
                builderSignal: AbortSignal | undefined;
            };

            /** Start a load that uploads no PCM on a processor that has stopped answering chunks, held at its build. */
            async function loadHeldAtItsBuild(name: string, signal?: AbortSignal): Promise<HeldLoad> {
                const building = Promise.withResolvers<{ lut: Uint32Array; arena: Uint32Array }>();
                buildZoneTables.mockReturnValueOnce(building.promise);
                const port = makePort({ uploadRequired: false, chunkAnswers: 'never' });
                const pending = loadWithoutPcm(port, name, signal);
                void pending.catch(() => {});
                await vi.waitFor(() => {
                    expect(buildZoneTables).toHaveBeenCalledTimes(1);
                });
                const loadToken = postedMessages(port)[0]!.loadToken;
                return { building, port, pending, loadToken, builderSignal: buildZoneTables.mock.calls[0]![1] };
            }

            it('ignores duplicate table acknowledgements across tables and within one table', async () => {
                buildZoneTables.mockResolvedValueOnce({
                    lut: new Uint32Array(2 * LEVAIN_ZONE_TABLE_CHUNK_ENTRIES),
                    arena: new Uint32Array(6 * LEVAIN_ZONE_TABLE_CHUNK_ENTRIES),
                });
                const port = makePort({ uploadRequired: false, chunkAnswers: 'never' });
                const pending = loadWithoutPcm(port, 'duplicate-table-ack');
                const settled = Promise.allSettled([pending]);
                try {
                    await vi.waitFor(() => expect(tableChunkCount(port)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT));
                    const chunks = postedMessages(port).filter((message) => message.type === 'zoneTableChunk');
                    const lut = chunks.find((message) => message.table === 'lut' && message.start === 0);
                    const arena = chunks.find((message) => message.table === 'arena' && message.start === 0);
                    if (!lut || !arena) {
                        throw new Error('Expected LUT and arena chunks at start zero');
                    }
                    const lutAck = {
                        type: 'zoneTableChunkWritten',
                        loadToken: lut.loadToken,
                        table: lut.table,
                        start: lut.start,
                    };
                    const arenaAck = {
                        type: 'zoneTableChunkWritten',
                        loadToken: arena.loadToken,
                        table: arena.table,
                        start: arena.start,
                    };
                    port.emit(lutAck);
                    await vi.waitFor(() => expect(tableChunkCount(port)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT + 1));
                    port.emit(lutAck);
                    await drainEventLoop();
                    expect(tableChunkCount(port)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT + 1);
                    port.emit(arenaAck);
                    await vi.waitFor(() => expect(tableChunkCount(port)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT + 2));
                    port.emit(arenaAck);
                    await drainEventLoop();
                    expect(tableChunkCount(port)).toBe(LEVAIN_SAMPLE_CHUNKS_IN_FLIGHT + 2);
                } finally {
                    port.emit({ type: 'disposed' });
                    await settled;
                }
            });

            it('rejects as processor ended and stages nothing when the processor is disposed during the build', async () => {
                const { building, port, pending, builderSignal } = await loadHeldAtItsBuild('ended-during-build');

                port.emit({ type: 'disposed' });

                await expect(pending).rejects.toThrow('Levain processor ended during sample-bank loading');
                expect(builderSignal?.aborted).toBe(true);
                building.resolve(tablesOfManyChunks());
                await pause(20);
                expect(postedTypes(port)).not.toContain('reserveZoneTables');
                expect(tableChunkCount(port)).toBe(0);
            }, 2000);

            it('rejects with the refusal and stages nothing when its sampleBankError arrives during the build', async () => {
                const { building, port, pending, loadToken, builderSignal } =
                    await loadHeldAtItsBuild('refused-during-build');

                port.emit({ type: 'sampleBankError', loadToken, message: 'Levain DSP rejected the zone' });

                await expect(pending).rejects.toThrow('Levain sample-bank load failed: Levain DSP rejected the zone');
                expect(builderSignal?.aborted).toBe(true);
                building.resolve(tablesOfManyChunks());
                await pause(20);
                expect(postedTypes(port)).not.toContain('reserveZoneTables');
                expect(tableChunkCount(port)).toBe(0);
            }, 2000);

            it('rejects as a shared-bank owner ending, not a failure of its own, when the worklet reports the owner it followed ended', async () => {
                const { port, pending, loadToken } = await loadHeldAtItsBuild('owner-ended-during-build');

                port.emit({
                    type: 'sampleBankError',
                    loadToken,
                    message: 'Levain processor was disposed during sample loading',
                    ownerEnded: true,
                });

                const rejection: unknown = await pending.catch((error: unknown) => error);
                expect(isSharedBankOwnerEndedError(rejection)).toBe(true);
            }, 2000);

            it('does not mark a refusal that names no ended owner as a shared-bank owner ending', async () => {
                const { port, pending, loadToken } = await loadHeldAtItsBuild('refusal-without-owner');

                port.emit({ type: 'sampleBankError', loadToken, message: 'Levain DSP rejected the zone' });

                const rejection: unknown = await pending.catch((error: unknown) => error);
                expect(rejection).toBeInstanceOf(Error);
                expect(isSharedBankOwnerEndedError(rejection)).toBe(false);
            }, 2000);

            it('returns its chunk credits when the processor ends during the build, so a later load of more chunks than the budget completes', async () => {
                const controller = new AbortController();
                const { building, port, pending } = await loadHeldAtItsBuild('credits-after-end', controller.signal);
                port.emit({ type: 'disposed' });
                building.resolve(tablesOfManyChunks());
                await pause(20);
                // The device goes away too: its load is aborted.
                controller.abort();
                await Promise.allSettled([pending]);

                buildZoneTables.mockResolvedValueOnce(tablesOfManyChunks());
                const healthy = makePort({ uploadRequired: false });
                await loadWithoutPcm(healthy, 'credits-healthy');

                expect(tableChunkCount(healthy)).toBe(7);
                expect(postedTypes(healthy)).toContain('commitSampleBank');
            }, 2000);
        });
    });
});
