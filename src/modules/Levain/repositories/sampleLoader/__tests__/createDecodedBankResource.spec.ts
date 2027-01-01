import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    createDecodedBankResource,
    type DecodedBank,
    type DecodedBankResource,
    type DecodedSample,
    type LoadDecodedBankInput,
} from '../createDecodedBankResource';

import type { InstrumentId, MicPositionType } from '../../../models/LevainPatch';
import type { SampleManifest } from '../sampleManifest';

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { warn: vi.fn() },
}));

class Deferred<T> {
    public readonly promise: Promise<T>;
    private resolvePromise: ((value: T) => void) | null = null;
    private rejectPromise: ((error: unknown) => void) | null = null;

    public constructor() {
        this.promise = new Promise<T>((resolve, reject) => {
            this.resolvePromise = resolve;
            this.rejectPromise = reject;
        });
    }

    public resolve(value: T): void {
        if (!this.resolvePromise) {
            throw new Error('Deferred resolve callback is unavailable');
        }
        this.resolvePromise(value);
    }

    public reject(error: unknown): void {
        if (!this.rejectPromise) {
            throw new Error('Deferred reject callback is unavailable');
        }
        this.rejectPromise(error);
    }
}

const DEFAULT_INPUT: LoadDecodedBankInput = {
    manifestUrl: '/samples/levain/violin-1/manifest.json',
    basePath: '/samples/levain/violin-1',
    expectedInstrumentId: 'violin-1',
    lod: { maxMics: 0, maxRoundRobins: 0 },
};

function createDeferred<T>(): Deferred<T> {
    return new Deferred<T>();
}

function createZone(file: string) {
    return {
        file,
        rootNote: 60,
        loKey: 0,
        hiKey: 127,
        loVel: 0,
        hiVel: 127,
        rrPos: 0,
        rrLen: 1,
        micId: 0,
        isRelease: false,
        loop: { mode: 'none' as const },
        gainDb: 0,
        attack: 0,
        decay: 0,
        sustain: 1,
        release: 0,
    };
}

function createManifest({
    articulationId = 0,
    files,
    instrumentId = 'violin-1',
    legatoTransitions = [],
    micId = 0,
    micPositions = ['close'],
}: {
    articulationId?: number;
    files: string[];
    instrumentId?: InstrumentId;
    legatoTransitions?: SampleManifest['legatoTransitions'];
    micId?: number;
    micPositions?: readonly MicPositionType[];
}): SampleManifest {
    return {
        version: 1,
        instrumentId,
        sampleRate: 48_000,
        micPositions,
        articulations: [
            {
                type: 'sustain',
                id: articulationId,
                zones: files.map((file) => ({ ...createZone(file), micId })),
            },
        ],
        legatoTransitions,
    };
}

function createTransition(
    file: string,
    overrides: Partial<SampleManifest['legatoTransitions'][number]> = {}
): SampleManifest['legatoTransitions'][number] {
    return {
        file,
        interval: 2,
        transitionType: 'slurred',
        dynamic: 'mf',
        crossfadeOutMs: 40,
        ...overrides,
    };
}

function createSample(value: number): DecodedSample {
    const buffer = new SharedArrayBuffer(Float32Array.BYTES_PER_ELEMENT);
    const data = new Float32Array(buffer);
    data[0] = value;
    return {
        data,
        frameCount: 1,
        channels: 1,
        sampleRate: 48_000,
    };
}

async function flushPromises(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
}

async function loadBank(
    resource: DecodedBankResource,
    input: LoadDecodedBankInput = DEFAULT_INPUT
): Promise<DecodedBank> {
    const lease = await resource.acquire(input);
    try {
        return lease.bank;
    } finally {
        lease.release();
    }
}

describe('createDecodedBankResource', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('deduplicates concurrent bank loads and returns one immutable bank object', async () => {
        const loadManifest = vi.fn().mockResolvedValue(createManifest({ files: ['a.wav'] }));
        const loadSample = vi.fn((_url: string, _signal: AbortSignal) => Promise.resolve(createSample(1)));
        const resource = createDecodedBankResource({
            maxDecodedBytes: 1024,
            maxConcurrentSampleLoads: 2,
            loadManifest,
            loadSample,
        });

        const [first, second] = await Promise.all([loadBank(resource), loadBank(resource)]);

        expect(first).toBe(second);
        expect(Object.isFrozen(first)).toBe(true);
        expect(loadManifest).toHaveBeenCalledTimes(1);
        expect(loadSample).toHaveBeenCalledTimes(1);
        expect(first.samples.get('a.wav')?.data.buffer).toBeInstanceOf(SharedArrayBuffer);
        expect(resource.getDiagnostics()).toMatchObject({
            cacheHits: 1,
            cacheMisses: 1,
            sampleLoads: 1,
            resolvedBanks: 1,
        });
    });

    it('announces the recordings it keeps before any sample is decoded, on a cache hit too', async () => {
        const announced = vi.fn();
        const sample = Promise.withResolvers<DecodedSample>();
        const resource = createDecodedBankResource({
            maxDecodedBytes: 1024,
            maxConcurrentSampleLoads: 1,
            loadManifest: vi.fn().mockResolvedValue(createManifest({ files: ['a.wav'] })),
            loadSample: () => sample.promise,
        });

        const first = loadBank(resource, { ...DEFAULT_INPUT, onBankSummary: announced });
        await vi.waitFor(() => expect(announced).toHaveBeenCalledTimes(1));
        expect(announced.mock.calls[0]![0]).toMatchObject({
            instrumentId: 'violin-1',
            recordings: [{ articulationId: 0, loKey: 0, hiKey: 127, take: 0 }],
        });

        sample.resolve(createSample(1));
        await first;
        await loadBank(resource, { ...DEFAULT_INPUT, onBankSummary: announced });
        expect(announced).toHaveBeenCalledTimes(2);
    });

    it("slices the loaded mic position names to the load's maxMics cap", async () => {
        const resource = createDecodedBankResource({
            maxDecodedBytes: 1024,
            maxConcurrentSampleLoads: 1,
            loadManifest: vi
                .fn()
                .mockResolvedValue(createManifest({ files: ['a.wav'], micPositions: ['close', 'room'] })),
            loadSample: vi.fn().mockResolvedValue(createSample(1)),
        });

        const bank = await loadBank(resource, { ...DEFAULT_INPUT, lod: { maxMics: 1, maxRoundRobins: 0 } });

        expect(bank.micPositions).toEqual(['close']);
    });

    it('marks declared positions without note-on zones unavailable when the load is uncapped', async () => {
        const resource = createDecodedBankResource({
            maxDecodedBytes: 1024,
            maxConcurrentSampleLoads: 1,
            loadManifest: vi
                .fn()
                .mockResolvedValue(createManifest({ files: ['a.wav'], micPositions: ['close', 'room'] })),
            loadSample: vi.fn().mockResolvedValue(createSample(1)),
        });

        const bank = await loadBank(resource);

        expect(bank.micPositions).toEqual(['close', null]);
    });

    it('keeps transitions only for loaded playable microphones and fetches only their files', async () => {
        const manifest = createManifest({
            files: ['close.wav'],
            micPositions: ['close', 'room'],
            legatoTransitions: [
                createTransition('close-slur.wav', { micId: 0 }),
                createTransition('room-slur.wav', { micId: 1 }),
                createTransition('shared-slur.wav'),
            ],
        });
        const loadSample = vi.fn().mockResolvedValue(createSample(1));
        const resource = createDecodedBankResource({
            loadManifest: vi.fn().mockResolvedValue(manifest),
            loadSample,
            maxConcurrentSampleLoads: 1,
        });

        const bank = await loadBank(resource);

        expect(bank.legatoTransitions.map((transition) => transition.file)).toEqual([
            'close-slur.wav',
            'shared-slur.wav',
        ]);
        expect(loadSample.mock.calls.map(([url]) => url)).toEqual([
            '/samples/levain/violin-1/close.wav',
            '/samples/levain/violin-1/close-slur.wav',
            '/samples/levain/violin-1/shared-slur.wav',
        ]);
        expect(bank.samples.has('room-slur.wav')).toBe(false);
    });

    it('drops a transition for a microphone the maxMics cap excludes, without fetching it', async () => {
        const manifest = createManifest({
            files: ['close.wav'],
            micPositions: ['close', 'room'],
            legatoTransitions: [
                createTransition('close-slur.wav', { micId: 0 }),
                createTransition('room-slur.wav', { micId: 1 }),
                createTransition('shared-slur.wav'),
            ],
        });
        const loadSample = vi.fn().mockResolvedValue(createSample(1));
        const resource = createDecodedBankResource({
            loadManifest: vi.fn().mockResolvedValue(manifest),
            loadSample,
            maxConcurrentSampleLoads: 1,
        });

        const bank = await loadBank(resource, { ...DEFAULT_INPUT, lod: { maxMics: 1, maxRoundRobins: 0 } });

        expect(bank.legatoTransitions.map((transition) => transition.file)).toEqual([
            'close-slur.wav',
            'shared-slur.wav',
        ]);
        expect(loadSample.mock.calls.map(([url]) => url)).not.toContain('/samples/levain/violin-1/room-slur.wav');
    });

    it('keeps a playable mic at engine index 1 without exposing absent mic 0', async () => {
        const manifest = createManifest({ files: ['room.wav'], micId: 1, micPositions: ['close', 'room'] });
        const resource = createDecodedBankResource({
            loadManifest: vi.fn().mockResolvedValue(manifest),
            loadSample: vi.fn().mockResolvedValue(createSample(1)),
        });

        const bank = await loadBank(resource);

        expect(bank.numMics).toBe(2);
        expect(bank.zones.map(({ zone }) => zone.micId)).toEqual([1]);
        expect(bank.micPositions).toEqual([null, 'room']);
    });

    it('exposes no mic when the LOD removes its only playable note-on zone', async () => {
        const manifest = createManifest({ files: ['room.wav'], micId: 1, micPositions: ['close', 'room'] });
        const resource = createDecodedBankResource({
            loadManifest: vi.fn().mockResolvedValue(manifest),
            loadSample: vi.fn().mockResolvedValue(createSample(1)),
        });

        await expect(loadBank(resource, { ...DEFAULT_INPUT, lod: { maxMics: 1, maxRoundRobins: 0 } })).rejects.toThrow(
            'no playable zones'
        );
    });

    it('does not count a retained release-only zone as a playable mic', async () => {
        const base = createManifest({ files: ['note.wav'], micPositions: ['close', 'room'] });
        const manifest: SampleManifest = {
            ...base,
            articulations: [
                {
                    ...base.articulations[0]!,
                    zones: [
                        { ...createZone('note.wav'), rrPos: 1 },
                        { ...createZone('release.wav'), micId: 1, isRelease: true },
                    ],
                },
            ],
        };
        const resource = createDecodedBankResource({
            loadManifest: vi.fn().mockResolvedValue(manifest),
            loadSample: vi.fn().mockResolvedValue(createSample(1)),
        });

        const bank = await loadBank(resource, { ...DEFAULT_INPUT, lod: { maxMics: 2, maxRoundRobins: 1 } });

        expect(bank.zones.map(({ zone }) => zone.file)).toEqual(['release.wav']);
        expect(bank.micPositions).toEqual([null, null]);
    });

    it('publishes a new worklet bank identity after cache invalidation', async () => {
        const resource = createDecodedBankResource({
            maxDecodedBytes: 1024,
            maxConcurrentSampleLoads: 1,
            loadManifest: vi.fn().mockResolvedValue(createManifest({ files: ['a.wav'] })),
            loadSample: vi.fn().mockResolvedValue(createSample(1)),
        });

        const first = await loadBank(resource);
        resource.invalidate(DEFAULT_INPUT);
        const replacement = await loadBank(resource);

        expect(replacement.bankKey).not.toBe(first.bankKey);
    });

    it('sizes the DSP articulation lookup for sparse canonical articulation ids', async () => {
        const resource = createDecodedBankResource({
            maxDecodedBytes: 1024,
            maxConcurrentSampleLoads: 1,
            loadManifest: vi.fn().mockResolvedValue(createManifest({ articulationId: 13, files: ['a.wav'] })),
            loadSample: vi.fn().mockResolvedValue(createSample(1)),
        });

        await expect(loadBank(resource)).resolves.toMatchObject({ numArticulations: 14 });
    });

    it('bounds sample fetch and decode work across a bank', async () => {
        const deferredSamples = [
            createDeferred<DecodedSample>(),
            createDeferred<DecodedSample>(),
            createDeferred<DecodedSample>(),
        ];
        const loadSample = vi.fn((_url: string, _signal: AbortSignal) => {
            const deferred = deferredSamples[loadSample.mock.calls.length - 1];
            if (!deferred) {
                throw new Error('Unexpected sample load');
            }
            return deferred.promise;
        });
        const resource = createDecodedBankResource({
            maxDecodedBytes: 1024,
            maxConcurrentSampleLoads: 2,
            loadManifest: vi.fn().mockResolvedValue(createManifest({ files: ['a.wav', 'b.wav', 'c.wav'] })),
            loadSample,
        });

        const bankPromise = loadBank(resource);
        await vi.waitFor(() => expect(loadSample).toHaveBeenCalledTimes(2));

        deferredSamples[0]?.resolve(createSample(1));
        await vi.waitFor(() => expect(loadSample).toHaveBeenCalledTimes(3));

        deferredSamples[1]?.resolve(createSample(2));
        deferredSamples[2]?.resolve(createSample(3));
        await expect(bankPromise).resolves.toMatchObject({ decodedByteLength: 12 });
    });

    it('does not enqueue every file in a large bank before a worker is available', async () => {
        const firstSample = createDeferred<DecodedSample>();
        const secondSample = createDeferred<DecodedSample>();
        const files = Array.from({ length: 64 }, (_, index) => `sample-${index}.wav`);
        const loadSample = vi.fn(() => {
            if (loadSample.mock.calls.length === 1) {
                return firstSample.promise;
            }
            if (loadSample.mock.calls.length === 2) {
                return secondSample.promise;
            }
            return Promise.resolve(createSample(loadSample.mock.calls.length));
        });
        const resource = createDecodedBankResource({
            maxDecodedBytes: 1024,
            maxConcurrentSampleLoads: 2,
            loadManifest: vi.fn().mockResolvedValue(createManifest({ files })),
            loadSample,
        });

        const bankPromise = loadBank(resource);
        await vi.waitFor(() => expect(loadSample).toHaveBeenCalledTimes(2));
        expect(resource.getDiagnostics()).toMatchObject({ activeSampleLoads: 2, queuedSampleLoads: 0 });

        firstSample.resolve(createSample(1));
        secondSample.resolve(createSample(2));

        await expect(bankPromise).resolves.toMatchObject({ decodedByteLength: 256 });
        expect(loadSample).toHaveBeenCalledTimes(64);
        expect(resource.getDiagnostics()).toMatchObject({ activeSampleLoads: 0, queuedSampleLoads: 0 });
    });

    it('accounts decoded PCM incrementally while a bank is still loading', async () => {
        const firstSample = createDeferred<DecodedSample>();
        const secondSample = createDeferred<DecodedSample>();
        const samples = [firstSample, secondSample];
        const loadSample = vi.fn(() => {
            const sample = samples[loadSample.mock.calls.length - 1];
            if (!sample) {
                throw new Error('Unexpected sample load');
            }
            return sample.promise;
        });
        const resource = createDecodedBankResource({
            maxDecodedBytes: 8,
            maxConcurrentSampleLoads: 2,
            loadManifest: vi.fn().mockResolvedValue(createManifest({ files: ['a.wav', 'b.wav'] })),
            loadSample,
        });

        const bank = loadBank(resource);
        await flushPromises();
        firstSample.resolve(createSample(1));
        await flushPromises();

        expect(resource.getDiagnostics()).toMatchObject({ decodedBytes: 4, inFlightBanks: 1, resolvedBanks: 0 });

        secondSample.resolve(createSample(2));
        await expect(bank).resolves.toMatchObject({ decodedByteLength: 8 });
        expect(resource.getDiagnostics()).toMatchObject({ decodedBytes: 8, inFlightBanks: 0, resolvedBanks: 1 });
    });

    it('does not cancel shared loading when one consumer is superseded', async () => {
        const deferredSample = createDeferred<DecodedSample>();
        const resource = createDecodedBankResource({
            maxDecodedBytes: 1024,
            maxConcurrentSampleLoads: 2,
            loadManifest: vi.fn().mockResolvedValue(createManifest({ files: ['a.wav'] })),
            loadSample: vi.fn(() => deferredSample.promise),
        });
        const controller = new AbortController();

        const cancelledConsumer = loadBank(resource, { ...DEFAULT_INPUT, signal: controller.signal });
        const remainingConsumer = loadBank(resource);
        controller.abort();
        deferredSample.resolve(createSample(1));

        await expect(cancelledConsumer).rejects.toMatchObject({ name: 'AbortError' });
        await expect(remainingConsumer).resolves.toMatchObject({ decodedByteLength: 4 });
        expect(resource.getDiagnostics()).toMatchObject({ resolvedBanks: 1, failedBanks: 0 });
    });

    it('aborts an abandoned load when its last consumer is superseded', async () => {
        const observedSignals: AbortSignal[] = [];
        const loadManifest = vi.fn().mockResolvedValue(createManifest({ files: ['a.wav'] }));
        const resource = createDecodedBankResource({
            maxDecodedBytes: 1024,
            maxConcurrentSampleLoads: 1,
            loadManifest,
            loadSample: vi.fn((_url: string, signal: AbortSignal) => {
                observedSignals.push(signal);
                return new Promise<DecodedSample>((_resolve, reject) => {
                    signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
                        once: true,
                    });
                });
            }),
        });
        const controller = new AbortController();

        const abandoned = loadBank(resource, { ...DEFAULT_INPUT, signal: controller.signal });
        await vi.waitFor(() => expect(observedSignals).toHaveLength(1));
        controller.abort();

        await expect(abandoned).rejects.toMatchObject({ name: 'AbortError' });
        expect(observedSignals[0]?.aborted).toBe(true);
        expect(resource.getDiagnostics()).toMatchObject({ inFlightBanks: 0, resolvedBanks: 0 });
        expect(loadManifest).toHaveBeenCalledTimes(1);
    });

    it('rejects a pre-aborted consumer without starting or touching a shared entry', async () => {
        const loadManifest = vi.fn().mockResolvedValue(createManifest({ files: ['a.wav'] }));
        const resource = createDecodedBankResource({
            maxDecodedBytes: 1024,
            maxConcurrentSampleLoads: 1,
            loadManifest,
            loadSample: vi.fn().mockResolvedValue(createSample(1)),
        });
        const controller = new AbortController();
        controller.abort();

        await expect(loadBank(resource, { ...DEFAULT_INPUT, signal: controller.signal })).rejects.toMatchObject({
            name: 'AbortError',
        });

        expect(loadManifest).not.toHaveBeenCalled();
        expect(resource.getDiagnostics()).toMatchObject({ cacheHits: 0, cacheMisses: 0, inFlightBanks: 0 });
    });

    it('observes cancellation triggered by the initial progress notification', async () => {
        const loadManifest = vi.fn().mockResolvedValue(createManifest({ files: ['a.wav'] }));
        const loadSample = vi.fn((_url: string, _signal: AbortSignal) => Promise.resolve(createSample(1)));
        const resource = createDecodedBankResource({
            maxDecodedBytes: 1024,
            maxConcurrentSampleLoads: 1,
            loadManifest,
            loadSample,
        });
        const controller = new AbortController();

        const cancelled = loadBank(resource, {
            ...DEFAULT_INPUT,
            signal: controller.signal,
            onProgress: () => controller.abort(),
        });

        await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
        await flushPromises();
        expect(loadSample).not.toHaveBeenCalled();
        expect(resource.getDiagnostics()).toMatchObject({ inFlightBanks: 0, resolvedBanks: 0 });
        await expect(loadBank(resource)).resolves.toMatchObject({ instrumentId: 'violin-1' });
        expect(loadSample).toHaveBeenCalledTimes(1);
    });

    it('isolates a throwing progress subscriber from the bank and other consumers', async () => {
        const healthyProgress = vi.fn();
        const resource = createDecodedBankResource({
            maxDecodedBytes: 1024,
            maxConcurrentSampleLoads: 1,
            loadManifest: vi.fn().mockResolvedValue(createManifest({ files: ['a.wav'] })),
            loadSample: vi.fn().mockResolvedValue(createSample(1)),
        });

        const throwingConsumer = loadBank(resource, {
            ...DEFAULT_INPUT,
            onProgress: () => {
                throw new Error('panel was disposed');
            },
        });
        const healthyConsumer = loadBank(resource, { ...DEFAULT_INPUT, onProgress: healthyProgress });

        await expect(throwingConsumer).resolves.toMatchObject({ decodedByteLength: 4 });
        await expect(healthyConsumer).resolves.toMatchObject({ decodedByteLength: 4 });
        expect(healthyProgress).toHaveBeenLastCalledWith(1);
        expect(resource.getDiagnostics()).toMatchObject({ failedBanks: 0, resolvedBanks: 1 });
    });

    it('removes a failed entry so a later request can retry explicitly', async () => {
        const loadSample = vi
            .fn()
            .mockRejectedValueOnce(new Error('decode failed'))
            .mockResolvedValueOnce(createSample(1));
        const loadManifest = vi.fn().mockResolvedValue(createManifest({ files: ['a.wav'] }));
        const resource = createDecodedBankResource({
            maxDecodedBytes: 1024,
            maxConcurrentSampleLoads: 1,
            loadManifest,
            loadSample,
        });

        await expect(loadBank(resource)).rejects.toThrow('decode failed');
        await expect(loadBank(resource)).resolves.toMatchObject({ decodedByteLength: 4 });

        expect(loadManifest).toHaveBeenCalledTimes(2);
        expect(loadSample).toHaveBeenCalledTimes(2);
        expect(resource.getDiagnostics()).toMatchObject({
            cacheMisses: 2,
            failedBanks: 1,
            resolvedBanks: 1,
        });
    });

    it('releases the global sample slot when a loader throws synchronously', async () => {
        const loadSample = vi
            .fn()
            .mockImplementationOnce(() => {
                throw new Error('synchronous decode failure');
            })
            .mockResolvedValueOnce(createSample(1));
        const resource = createDecodedBankResource({
            maxDecodedBytes: 1024,
            maxConcurrentSampleLoads: 1,
            loadManifest: vi.fn().mockResolvedValue(createManifest({ files: ['a.wav'] })),
            loadSample,
        });

        await expect(loadBank(resource)).rejects.toThrow('synchronous decode failure');
        expect(resource.getDiagnostics()).toMatchObject({ activeSampleLoads: 0, sampleLoadFailures: 1 });

        await expect(loadBank(resource)).resolves.toMatchObject({ decodedByteLength: 4 });
        expect(loadSample).toHaveBeenCalledTimes(2);
        expect(resource.getDiagnostics()).toMatchObject({ activeSampleLoads: 0, resolvedBanks: 1 });
    });

    it('removes a manifest entry when its loader throws synchronously', async () => {
        const loadManifest = vi
            .fn()
            .mockImplementationOnce(() => {
                throw new Error('synchronous manifest failure');
            })
            .mockResolvedValueOnce(createManifest({ files: ['a.wav'] }));
        const resource = createDecodedBankResource({
            maxDecodedBytes: 1024,
            maxConcurrentSampleLoads: 1,
            loadManifest,
            loadSample: vi.fn().mockResolvedValue(createSample(1)),
        });

        await expect(loadBank(resource)).rejects.toThrow('synchronous manifest failure');
        await expect(loadBank(resource)).resolves.toMatchObject({ decodedByteLength: 4 });

        expect(loadManifest).toHaveBeenCalledTimes(2);
        expect(resource.getDiagnostics()).toMatchObject({ manifestLoads: 2, resolvedBanks: 1 });
    });

    it('settles invalidated manifest consumers without allowing stale work to resurrect a bank', async () => {
        const manifest = createDeferred<SampleManifest>();
        const loadSample = vi.fn().mockResolvedValue(createSample(1));
        const resource = createDecodedBankResource({
            maxDecodedBytes: 1024,
            maxConcurrentSampleLoads: 1,
            loadManifest: vi.fn(() => manifest.promise),
            loadSample,
        });

        const staleLoad = loadBank(resource);
        await flushPromises();
        resource.invalidate(DEFAULT_INPUT);

        await expect(staleLoad).rejects.toMatchObject({ name: 'AbortError' });
        expect(loadSample).not.toHaveBeenCalled();
        expect(resource.getDiagnostics()).toMatchObject({ inFlightBanks: 0, resolvedBanks: 0 });

        manifest.resolve(createManifest({ files: ['a.wav'] }));
        await flushPromises();
        expect(loadSample).not.toHaveBeenCalled();
        expect(resource.getDiagnostics()).toMatchObject({ inFlightBanks: 0, resolvedBanks: 0 });
    });

    it('settles manifest consumers when clear aborts a loader that ignores its signal', async () => {
        const manifest = createDeferred<SampleManifest>();
        const loadSample = vi.fn().mockResolvedValue(createSample(1));
        const resource = createDecodedBankResource({
            maxDecodedBytes: 1024,
            maxConcurrentSampleLoads: 1,
            loadManifest: vi.fn(() => manifest.promise),
            loadSample,
        });

        const staleLoad = loadBank(resource);
        await flushPromises();
        resource.clear();

        await expect(staleLoad).rejects.toMatchObject({ name: 'AbortError' });
        expect(resource.getDiagnostics()).toMatchObject({ inFlightBanks: 0, resolvedBanks: 0 });

        manifest.resolve(createManifest({ files: ['a.wav'] }));
        await flushPromises();
        expect(loadSample).not.toHaveBeenCalled();
        expect(resource.getDiagnostics()).toMatchObject({ inFlightBanks: 0, resolvedBanks: 0 });
    });

    it('settles bank consumers while an invalidated sample loader finishes physically', async () => {
        const sample = createDeferred<DecodedSample>();
        const loadSample = vi.fn(() => sample.promise);
        const resource = createDecodedBankResource({
            maxDecodedBytes: 1024,
            maxConcurrentSampleLoads: 1,
            loadManifest: vi.fn().mockResolvedValue(createManifest({ files: ['a.wav'] })),
            loadSample,
        });

        const staleLoad = loadBank(resource);
        await vi.waitFor(() => expect(loadSample).toHaveBeenCalledTimes(1));
        resource.invalidate(DEFAULT_INPUT);

        await expect(staleLoad).rejects.toMatchObject({ name: 'AbortError' });
        expect(resource.getDiagnostics()).toMatchObject({
            activeSampleLoads: 1,
            inFlightBanks: 0,
            resolvedBanks: 0,
        });

        const retry = loadBank(resource);
        await vi.waitFor(() =>
            expect(resource.getDiagnostics()).toMatchObject({ activeSampleLoads: 1, queuedSampleLoads: 1 })
        );
        expect(loadSample).toHaveBeenCalledTimes(1);

        sample.resolve(createSample(1));
        await expect(retry).resolves.toMatchObject({ decodedByteLength: 4 });
        expect(loadSample).toHaveBeenCalledTimes(2);
        expect(resource.getDiagnostics()).toMatchObject({
            activeSampleLoads: 0,
            inFlightBanks: 0,
            queuedSampleLoads: 0,
            resolvedBanks: 1,
        });

        resource.invalidate(DEFAULT_INPUT);
        expect(resource.getDiagnostics()).toMatchObject({ decodedBytes: 0, resolvedBanks: 0 });
    });

    it('clears cancelled bank PCM before reusing its decoded-memory budget', async () => {
        const decodedSample = createDeferred<DecodedSample>();
        const pendingSample = createDeferred<DecodedSample>();
        const celloInput = {
            ...DEFAULT_INPUT,
            manifestUrl: '/samples/levain/cello/manifest.json',
            basePath: '/samples/levain/cello',
            expectedInstrumentId: 'cello',
        };
        const loadManifest = vi.fn((url: string) => {
            if (url.includes('cello')) {
                return Promise.resolve(createManifest({ files: ['cello.wav'], instrumentId: 'cello' }));
            }
            return Promise.resolve(createManifest({ files: ['decoded.wav', 'pending.wav'] }));
        });
        const loadSample = vi.fn((url: string) => {
            if (url.includes('decoded.wav')) {
                return decodedSample.promise;
            }
            if (url.includes('pending.wav')) {
                return pendingSample.promise;
            }
            return Promise.resolve(createSample(1));
        });
        const resource = createDecodedBankResource({
            maxDecodedBytes: 4,
            maxConcurrentSampleLoads: 2,
            loadManifest,
            loadSample,
        });

        const cancelledLoad = loadBank(resource);
        await vi.waitFor(() =>
            expect(resource.getDiagnostics()).toMatchObject({ activeSampleLoads: 2, inFlightBanks: 1 })
        );
        expect(resource.getDiagnostics()).toMatchObject({ activeSampleLoads: 2, decodedBytes: 0, inFlightBanks: 1 });

        decodedSample.resolve(createSample(1));
        await vi.waitFor(() =>
            expect(resource.getDiagnostics()).toMatchObject({ activeSampleLoads: 1, decodedBytes: 4, inFlightBanks: 1 })
        );
        expect(resource.getDiagnostics()).toMatchObject({ activeSampleLoads: 1, decodedBytes: 4, inFlightBanks: 1 });

        resource.invalidate(DEFAULT_INPUT);
        await expect(cancelledLoad).rejects.toMatchObject({ name: 'AbortError' });
        expect(resource.getDiagnostics()).toMatchObject({ activeSampleLoads: 1, decodedBytes: 0, inFlightBanks: 0 });

        await expect(loadBank(resource, celloInput)).resolves.toMatchObject({ decodedByteLength: 4 });
        expect(resource.getDiagnostics()).toMatchObject({ activeSampleLoads: 1, decodedBytes: 4, resolvedBanks: 1 });

        pendingSample.resolve(createSample(2));
        await vi.waitFor(() => expect(resource.getDiagnostics()).toMatchObject({ activeSampleLoads: 0 }));
        expect(resource.getDiagnostics()).toMatchObject({ activeSampleLoads: 0, decodedBytes: 4, resolvedBanks: 1 });
    });

    it('rejects a manifest whose identity does not match the requested instrument', async () => {
        const loadSample = vi.fn().mockResolvedValue(createSample(1));
        const resource = createDecodedBankResource({
            maxDecodedBytes: 1024,
            maxConcurrentSampleLoads: 1,
            loadManifest: vi.fn().mockResolvedValue(createManifest({ files: ['cello.wav'], instrumentId: 'cello' })),
            loadSample,
        });

        await expect(loadBank(resource)).rejects.toThrow(
            'Levain manifest instrument cello does not match requested violin-1'
        );

        expect(loadSample).not.toHaveBeenCalled();
        expect(resource.getDiagnostics()).toMatchObject({ cacheMisses: 0, inFlightBanks: 0, resolvedBanks: 0 });
    });

    it('evicts least-recently-used decoded banks by byte weight', async () => {
        const loadManifest = vi.fn((url: string) => {
            const instrumentId = url.includes('violin') ? 'violin-1' : 'cello';
            return Promise.resolve(createManifest({ files: [`${instrumentId}.wav`], instrumentId }));
        });
        const resource = createDecodedBankResource({
            maxDecodedBytes: 4,
            maxConcurrentSampleLoads: 1,
            loadManifest,
            loadSample: vi.fn().mockResolvedValue(createSample(1)),
        });
        const celloInput = {
            ...DEFAULT_INPUT,
            manifestUrl: '/samples/levain/cello/manifest.json',
            basePath: '/samples/levain/cello',
            expectedInstrumentId: 'cello',
        };

        await loadBank(resource);
        await loadBank(resource, celloInput);
        await loadBank(resource);

        expect(loadManifest).toHaveBeenCalledTimes(3);
        expect(resource.getDiagnostics()).toMatchObject({
            evictions: 2,
            decodedBytes: 4,
            resolvedBanks: 1,
        });
    });

    it('does not evict a decoded bank while a consumer still owns its samples', async () => {
        const loadManifest = vi.fn((url: string) => {
            const instrumentId = url.includes('violin') ? 'violin-1' : 'cello';
            return Promise.resolve(createManifest({ files: [`${instrumentId}.wav`], instrumentId }));
        });
        const resource = createDecodedBankResource({
            maxDecodedBytes: 4,
            maxConcurrentSampleLoads: 1,
            loadManifest,
            loadSample: vi.fn().mockResolvedValue(createSample(1)),
        });
        const celloInput = {
            ...DEFAULT_INPUT,
            manifestUrl: '/samples/levain/cello/manifest.json',
            basePath: '/samples/levain/cello',
            expectedInstrumentId: 'cello',
        };

        const heldLease = await resource.acquire(DEFAULT_INPUT);

        const queued = loadBank(resource, celloInput);
        await vi.waitFor(() => expect(loadManifest).toHaveBeenCalledTimes(2));
        expect(heldLease.bank.samples.size).toBe(1);
        expect(resource.getDiagnostics()).toMatchObject({ activeLeases: 1, decodedBytes: 4, resolvedBanks: 1 });
        heldLease.release();
        await expect(queued).resolves.toMatchObject({ instrumentId: 'cello' });
    });

    it('keeps retired PCM accounted until the final lease is released', async () => {
        const resource = createDecodedBankResource({
            maxDecodedBytes: 4,
            maxConcurrentSampleLoads: 1,
            loadManifest: vi.fn().mockResolvedValue(createManifest({ files: ['violin-1.wav'] })),
            loadSample: vi.fn().mockResolvedValue(createSample(1)),
        });
        const [firstLease, secondLease] = await Promise.all([
            resource.acquire(DEFAULT_INPUT),
            resource.acquire(DEFAULT_INPUT),
        ]);

        resource.clear();

        expect(resource.getDiagnostics()).toMatchObject({ activeLeases: 2, decodedBytes: 4, resolvedBanks: 0 });
        firstLease.release();
        expect(resource.getDiagnostics()).toMatchObject({ activeLeases: 1, decodedBytes: 4, resolvedBanks: 0 });
        secondLease.release();
        expect(resource.getDiagnostics()).toMatchObject({ activeLeases: 0, decodedBytes: 0, resolvedBanks: 0 });
    });

    it('admits a newer distinct bank only after an older decode completes and releases', async () => {
        const violinSample = createDeferred<DecodedSample>();
        const celloSample = createDeferred<DecodedSample>();
        const loadManifest = vi.fn((url: string) => {
            const instrumentId = url.includes('violin') ? 'violin-1' : 'cello';
            return Promise.resolve(createManifest({ files: [`${instrumentId}.wav`], instrumentId }));
        });
        const loadSample = vi.fn((url: string) =>
            url.includes('violin') ? violinSample.promise : celloSample.promise
        );
        const resource = createDecodedBankResource({ maxDecodedBytes: 4, loadManifest, loadSample });
        const violinLoad = loadBank(resource);
        const celloLoad = loadBank(resource, {
            ...DEFAULT_INPUT,
            manifestUrl: '/cello/manifest.json',
            basePath: '/cello',
            expectedInstrumentId: 'cello',
        });
        await vi.waitFor(() => expect(loadSample).toHaveBeenCalledTimes(1));
        violinSample.resolve(createSample(1));
        await expect(violinLoad).resolves.toMatchObject({ instrumentId: 'violin-1' });
        await vi.waitFor(() => expect(loadSample).toHaveBeenCalledTimes(2));
        celloSample.resolve(createSample(2));
        await expect(celloLoad).resolves.toMatchObject({ instrumentId: 'cello' });
        expect(resource.getDiagnostics()).toMatchObject({ evictions: 1, failedBanks: 0, resolvedBanks: 1 });
    });

    it('admits five distinct bank cohorts in order until their last leases release', async () => {
        const instruments = ['violin-1', 'violin-2', 'viola', 'cello', 'double-bass'] as const;
        const inputs = instruments.map((instrumentId) => ({
            ...DEFAULT_INPUT,
            manifestUrl: `/samples/levain/${instrumentId}/manifest.json`,
            basePath: `/samples/levain/${instrumentId}`,
            expectedInstrumentId: instrumentId,
        }));
        const loadSample = vi.fn().mockResolvedValue(createSample(1));
        const resource = createDecodedBankResource({
            maxDecodedBytes: 4,
            loadManifest: (url) =>
                Promise.resolve(
                    createManifest({
                        instrumentId: instruments.find((id) => url.includes(`/${id}/`))!,
                        files: ['note.wav'],
                    })
                ),
            loadSample,
        });
        const firstLoad = resource.acquire(inputs[0]!);
        const sameKeyLoad = resource.acquire(inputs[0]!);
        const loads = [firstLoad, ...inputs.slice(1).map((input) => resource.acquire(input))];
        // Observe every rejection even on the broken implementation.
        const outcomes = Promise.allSettled(loads);
        const first = await loads[0]!;
        const sameKey = await sameKeyLoad;
        expect(sameKey.bank).toBe(first.bank);
        expect(loadSample).toHaveBeenCalledTimes(1);
        first.release();
        expect(resource.getDiagnostics().activeLeases).toBe(1);
        expect(loadSample).toHaveBeenCalledTimes(1);
        sameKey.release();
        for (let index = 1; index < loads.length; index++) {
            const lease = await loads[index]!;
            expect(lease.bank.instrumentId).toBe(instruments[index]);
            expect(loadSample).toHaveBeenCalledTimes(index + 1);
            expect(resource.getDiagnostics()).toMatchObject({ activeLeases: 1, decodedBytes: 4 });
            lease.release();
        }
        expect((await outcomes).every((outcome) => outcome.status === 'fulfilled')).toBe(true);
        expect(resource.getDiagnostics()).toMatchObject({
            activeLeases: 0,
            decodedBytes: 4,
            failedBanks: 0,
            evictions: 4,
        });
    });

    it('admits an earlier distinct waiter before a late request for the held bank', async () => {
        const loadSample = vi.fn(() => Promise.resolve(createSample(1)));
        const resource = createDecodedBankResource({
            maxDecodedBytes: 4,
            loadManifest: (url) =>
                Promise.resolve(
                    createManifest({
                        instrumentId: url.includes('cello') ? 'cello' : 'violin-1',
                        files: ['note.wav'],
                    })
                ),
            loadSample,
        });
        const held = await resource.acquire(DEFAULT_INPUT);
        const celloProgress = vi.fn();
        const lateProgress = vi.fn();
        let celloLease: Awaited<ReturnType<typeof resource.acquire>> | undefined;
        let lateLease: Awaited<ReturnType<typeof resource.acquire>> | undefined;
        const cello = resource
            .acquire({
                ...DEFAULT_INPUT,
                manifestUrl: '/cello/manifest.json',
                basePath: '/cello',
                expectedInstrumentId: 'cello',
                onProgress: celloProgress,
            })
            .then((lease) => {
                celloLease = lease;
                return lease;
            });
        await vi.waitFor(() => expect(celloProgress).toHaveBeenCalledWith(0));
        const late = resource.acquire({ ...DEFAULT_INPUT, onProgress: lateProgress }).then((lease) => {
            lateLease = lease;
            return lease;
        });
        const outcomes = Promise.allSettled([cello, late]);
        try {
            await vi.waitFor(() => expect(lateProgress).toHaveBeenCalledWith(0));
            held.release();
            const next = await Promise.race([cello, late]);
            expect(next.bank.instrumentId).toBe('cello');
            expect(resource.getDiagnostics()).toMatchObject({ activeLeases: 1, decodedBytes: 4 });
            next.release();
            const last = await late;
            expect(last.bank.instrumentId).toBe('violin-1');
            expect(loadSample).toHaveBeenCalledTimes(3);
            last.release();
            expect((await outcomes).every((outcome) => outcome.status === 'fulfilled')).toBe(true);
        } finally {
            held.release();
            celloLease?.release();
            lateLease?.release();
            resource.clear();
            await outcomes;
        }
    });

    it('retires an empty cancelled cohort before a late request for its key', async () => {
        const instruments = ['violin-1', 'cello', 'viola'] as const;
        const inputFor = (instrumentId: (typeof instruments)[number]) => ({
            ...DEFAULT_INPUT,
            manifestUrl: `/${instrumentId}/manifest.json`,
            basePath: `/${instrumentId}`,
            expectedInstrumentId: instrumentId,
        });
        const loadSample = vi.fn((_url: string, _signal: AbortSignal) => Promise.resolve(createSample(1)));
        const resource = createDecodedBankResource({
            maxDecodedBytes: 4,
            loadManifest: (url) =>
                Promise.resolve(
                    createManifest({
                        instrumentId: instruments.find((instrumentId) => url.includes(`/${instrumentId}/`))!,
                        files: ['note.wav'],
                    })
                ),
            loadSample,
        });
        const held = await resource.acquire(inputFor('violin-1'));
        const cancelled = new AbortController();
        const celloProgress = vi.fn();
        const violaProgress = vi.fn();
        const cello = resource.acquire({ ...inputFor('cello'), signal: cancelled.signal, onProgress: celloProgress });
        const celloRejection = expect(cello).rejects.toMatchObject({ name: 'AbortError' });
        await vi.waitFor(() => expect(celloProgress).toHaveBeenCalledWith(0));
        const viola = resource.acquire({ ...inputFor('viola'), onProgress: violaProgress });
        await vi.waitFor(() => expect(violaProgress).toHaveBeenCalledWith(0));
        cancelled.abort();
        await celloRejection;
        const lateProgress = vi.fn();
        const lateCello = resource.acquire({ ...inputFor('cello'), onProgress: lateProgress });
        const outcomes = Promise.allSettled([viola, lateCello]);
        let violaLease: Awaited<typeof viola> | undefined;
        let celloLease: Awaited<typeof lateCello> | undefined;
        try {
            await vi.waitFor(() => expect(lateProgress).toHaveBeenCalledWith(0));
            held.release();
            await vi.waitFor(() => expect(loadSample).toHaveBeenCalledTimes(2));
            expect(loadSample.mock.calls[1]?.[0]).toBe('/viola/note.wav');
            violaLease = await viola;
            violaLease.release();
            celloLease = await lateCello;
            celloLease.release();
            expect((await outcomes).every((outcome) => outcome.status === 'fulfilled')).toBe(true);
        } finally {
            held.release();
            violaLease?.release();
            celloLease?.release();
            resource.clear();
            await outcomes;
        }
    });

    it.each(['abort', 'invalidate', 'clear'] as const)(
        'withdraws a queued bank on %s without disturbing the held PCM',
        async (reason) => {
            const resource = createDecodedBankResource({
                maxDecodedBytes: 4,
                loadManifest: (url) =>
                    Promise.resolve(
                        createManifest({
                            instrumentId: url.includes('cello') ? 'cello' : 'violin-1',
                            files: ['note.wav'],
                        })
                    ),
                loadSample: () => Promise.resolve(createSample(1)),
            });
            const held = await resource.acquire(DEFAULT_INPUT);
            const controller = new AbortController();
            const progress = vi.fn();
            const input = {
                ...DEFAULT_INPUT,
                manifestUrl: '/cello/manifest.json',
                basePath: '/cello',
                expectedInstrumentId: 'cello',
                signal: controller.signal,
                onProgress: progress,
            };
            const queued = resource.acquire(input);
            const rejected = expect(queued).rejects.toMatchObject({ name: 'AbortError' });
            await vi.waitFor(() => expect(progress).toHaveBeenCalledWith(0));
            held.reportActivity();
            expect(progress).toHaveBeenLastCalledWith({ type: 'activity' });
            if (reason === 'abort') {
                controller.abort();
            }
            if (reason === 'invalidate') {
                resource.invalidate(input);
            }
            if (reason === 'clear') {
                resource.clear();
            }
            await rejected;
            const reports = progress.mock.calls.length;
            held.reportActivity();
            expect(progress).toHaveBeenCalledTimes(reports);
            expect(resource.getDiagnostics()).toMatchObject({ activeLeases: 1, decodedBytes: 4 });
            const successor = resource.acquire({ ...input, signal: undefined, onProgress: undefined });
            held.release();
            const next = await successor;
            expect(next.bank.instrumentId).toBe('cello');
            next.release();
            held.reportActivity();
            expect(progress).toHaveBeenCalledTimes(reports);
            expect(resource.getDiagnostics()).toMatchObject({ activeLeases: 0, decodedBytes: 4 });
        }
    );

    it.each(['release', 'abort', 'invalidate', 'clear'] as const)(
        'renews only opaque shipment members and queues, fencing %s',
        async (ending) => {
            const resource = createDecodedBankResource({
                loadManifest: (url) =>
                    Promise.resolve(
                        createManifest({
                            instrumentId: url.includes('cello') ? 'cello' : 'violin-1',
                            files: ['note.wav'],
                        })
                    ),
                loadSample: () => Promise.resolve(createSample(1)),
            });
            const controller = new AbortController();
            const ownerProgress = vi.fn();
            const followerProgress = vi.fn();
            const nativeProgress = vi.fn();
            const otherProgress = vi.fn();
            const queuedProgress = vi.fn();
            const owner = await resource.acquire({ ...DEFAULT_INPUT, onProgress: ownerProgress });
            const follower = await resource.acquire({
                ...DEFAULT_INPUT,
                onProgress: followerProgress,
                signal: controller.signal,
            });
            const native = await resource.acquire({ ...DEFAULT_INPUT, onProgress: nativeProgress });
            const other = await resource.acquire({ ...DEFAULT_INPUT, onProgress: otherProgress });
            const group = Symbol('owner shipment');
            owner.setSharedShipmentGroup(group);
            follower.setSharedShipmentGroup(group);
            other.setSharedShipmentGroup(Symbol('independent shipment'));
            const queued = resource.acquire({
                ...DEFAULT_INPUT,
                manifestUrl: '/cello/manifest.json',
                basePath: '/cello',
                expectedInstrumentId: 'cello',
                onProgress: queuedProgress,
            });
            const queuedOutcome = Promise.allSettled([queued]);
            await vi.waitFor(() => expect(queuedProgress).toHaveBeenCalledWith(0));
            const reset = () => {
                for (const listener of [
                    ownerProgress,
                    followerProgress,
                    nativeProgress,
                    otherProgress,
                    queuedProgress,
                ]) {
                    listener.mockClear();
                }
            };
            try {
                reset();
                owner.reportActivity();
                expect(ownerProgress).toHaveBeenCalledTimes(1);
                expect(queuedProgress).toHaveBeenCalledTimes(1);
                expect(followerProgress).not.toHaveBeenCalled();
                reset();
                owner.reportSharedShipmentActivity();
                expect(ownerProgress).toHaveBeenCalledExactlyOnceWith({ type: 'activity' });
                expect(followerProgress).toHaveBeenCalledExactlyOnceWith({ type: 'activity' });
                expect(queuedProgress).toHaveBeenCalledExactlyOnceWith({ type: 'activity' });
                expect(nativeProgress).not.toHaveBeenCalled();
                expect(otherProgress).not.toHaveBeenCalled();
                expect(resource.getDiagnostics()).toMatchObject({ activeLeases: 4, decodedBytes: 4 });
                if (ending === 'release') {
                    follower.release();
                }
                if (ending === 'abort') {
                    controller.abort();
                }
                if (ending === 'invalidate') {
                    resource.invalidate(DEFAULT_INPUT);
                }
                if (ending === 'clear') {
                    resource.clear();
                }
                reset();
                follower.setSharedShipmentGroup(group);
                owner.reportSharedShipmentActivity();
                expect(followerProgress).not.toHaveBeenCalled();
                follower.reportSharedShipmentActivity();
                expect(followerProgress).not.toHaveBeenCalled();
                if (ending === 'invalidate' || ending === 'clear') {
                    expect(ownerProgress).not.toHaveBeenCalled();
                }
            } finally {
                for (const lease of [owner, follower, native, other]) {
                    lease.release();
                }
                resource.clear();
                const [outcome] = await queuedOutcome;
                if (outcome?.status === 'fulfilled') {
                    outcome.value.release();
                }
                expect(resource.getDiagnostics()).toMatchObject({ activeLeases: 0, decodedBytes: 0 });
            }
        }
    );

    it('does not pin cached PCM for a queued cache hit while the admitted bank needs eviction', async () => {
        const secondSample = createDeferred<DecodedSample>();
        const resource = createDecodedBankResource({
            maxDecodedBytes: 4,
            loadManifest: (url) =>
                Promise.resolve(
                    createManifest({ instrumentId: url.includes('cello') ? 'cello' : 'violin-1', files: ['note.wav'] })
                ),
            loadSample: (url) => (url.includes('cello') ? secondSample.promise : Promise.resolve(createSample(1))),
        });
        await loadBank(resource);
        const celloInput = {
            ...DEFAULT_INPUT,
            manifestUrl: '/cello/manifest.json',
            basePath: '/cello',
            expectedInstrumentId: 'cello',
        };
        const loading = resource.acquire(celloInput);
        const queued = resource.acquire(DEFAULT_INPUT);
        secondSample.resolve(createSample(2));
        const cello = await loading;
        expect(cello.bank.instrumentId).toBe('cello');
        cello.release();
        const violin = await queued;
        expect(violin.bank.instrumentId).toBe('violin-1');
        violin.release();
        expect(resource.getDiagnostics()).toMatchObject({
            failedBanks: 0,
            activeLeases: 0,
            decodedBytes: 4,
            evictions: 2,
        });
    });

    it('drains a queued bank after its predecessor fails to decode', async () => {
        const failing = createDeferred<DecodedSample>();
        const sampleStarted = Promise.withResolvers<void>();
        const resource = createDecodedBankResource({
            maxDecodedBytes: 4,
            loadManifest: (url) =>
                Promise.resolve(
                    createManifest({ instrumentId: url.includes('cello') ? 'cello' : 'violin-1', files: ['note.wav'] })
                ),
            loadSample: (url) => {
                sampleStarted.resolve();
                return url.includes('cello') ? Promise.resolve(createSample(1)) : failing.promise;
            },
        });
        const failed = resource.acquire(DEFAULT_INPUT);
        const rejected = expect(failed).rejects.toThrow('decode refused');
        const queued = resource.acquire({
            ...DEFAULT_INPUT,
            manifestUrl: '/cello/manifest.json',
            basePath: '/cello',
            expectedInstrumentId: 'cello',
        });
        await sampleStarted.promise;
        failing.reject(new Error('decode refused'));
        await rejected;
        const lease = await queued;
        expect(lease.bank.instrumentId).toBe('cello');
        lease.release();
        expect(resource.getDiagnostics()).toMatchObject({ failedBanks: 1, activeLeases: 0, decodedBytes: 4 });
    });

    it('rejects a bank that exceeds the decoded-memory budget', async () => {
        const loadManifest = vi.fn().mockResolvedValue(createManifest({ files: ['oversized.wav'] }));
        const resource = createDecodedBankResource({
            maxDecodedBytes: 3,
            maxConcurrentSampleLoads: 1,
            loadManifest,
            loadSample: vi.fn().mockResolvedValue(createSample(1)),
        });

        await expect(loadBank(resource)).rejects.toThrow('Levain decoded-bank memory budget exceeded');

        expect(loadManifest).toHaveBeenCalledTimes(1);
        expect(resource.getDiagnostics()).toMatchObject({
            decodedBytes: 0,
            failedBanks: 1,
            resolvedBanks: 0,
        });
    });

    it('revalidates a same-URL manifest after explicit invalidation', async () => {
        const loadManifest = vi
            .fn()
            .mockResolvedValueOnce(createManifest({ files: ['first.wav'] }))
            .mockResolvedValueOnce(createManifest({ files: ['replacement.wav'] }));
        const resource = createDecodedBankResource({
            maxDecodedBytes: 1024,
            maxConcurrentSampleLoads: 1,
            loadManifest,
            loadSample: vi.fn().mockResolvedValue(createSample(1)),
        });

        const first = await loadBank(resource);
        resource.invalidate(DEFAULT_INPUT);
        const second = await loadBank(resource);

        expect(first.files).toEqual(['first.wav']);
        expect(second.files).toEqual(['replacement.wav']);
        expect(loadManifest).toHaveBeenCalledTimes(2);
        expect(resource.getDiagnostics()).toMatchObject({ resolvedBanks: 1 });
    });
});
