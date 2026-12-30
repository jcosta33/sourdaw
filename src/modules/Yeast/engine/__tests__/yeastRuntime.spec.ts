import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { YeastNotesOffPayload } from '../../events/YeastNotesOffPayload';
import type { MidiEvent, TransportInfo } from '../../models/MidiEvent';
import type { YeastPreviewBlock } from '../../models/YeastPreviewSnapshot';
import type { YeastProcessorCommand } from '../../models/YeastProcessorCommand';
import type { YeastProcessorProjection } from '../../models/YeastProcessorProjection';
import type { YeastWorkerResult } from '../YeastWorkerClient';

const createNode = vi.hoisted(() => vi.fn());

vi.mock('../YeastWorkerClient', () => ({
    createYeastWorker: createNode,
}));

type Deferred<T> = {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (reason?: unknown) => void;
};

type RuntimeBlockInput = {
    context: BaseAudioContext;
    rackId?: string;
    routeId?: string;
    trackId: string;
    projection: YeastProcessorProjection;
    events: readonly MidiEvent[];
    blockStartSamples: number;
    blockEndSamples: number;
    transport: TransportInfo;
    preserveInputTrackIds?: boolean;
    browserPlayStartup?: { isCurrent: () => boolean; claimColdStart: () => boolean; allowExtendedStartup: boolean };
};

type RuntimeWithTransaction = typeof import('../yeastRuntime') & {
    processYeastRuntimeTransaction: (input: RuntimeBlockInput) => Promise<MidiEvent[] | null>;
};

type RuntimeWithStandaloneBlock = typeof import('../yeastRuntime') & {
    processYeastRuntimeBlock: (input: Omit<RuntimeBlockInput, 'projection'>) => Promise<MidiEvent[] | null>;
};

function deferred<T>(): Deferred<T> {
    let resolveDeferred!: (value: T) => void;
    let rejectDeferred!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => {
        resolveDeferred = resolve;
        rejectDeferred = reject;
    });
    return { promise, resolve: resolveDeferred, reject: rejectDeferred };
}

async function flushRuntimeQueue(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
}

function makeNode(context: BaseAudioContext) {
    let terminalErrorHandler: ((error: Error) => void) | null = null;
    let notesOffHandler: ((notesOff: YeastNotesOffPayload[]) => void) | null = null;
    let previewHandler: ((preview: YeastPreviewBlock) => void) | null = null;
    return {
        context,
        processBlock: vi.fn<
            (
                events: readonly MidiEvent[],
                blockStart: number,
                blockEnd: number,
                transport: TransportInfo,
                trackId: string,
                previewEnabled?: boolean,
                rackId?: string,
                routeId?: string,
                captureEpoch?: number,
                preserveInputTrackIds?: boolean
            ) => Promise<MidiEvent[]>
        >(() => Promise.resolve([])),
        setProjection: vi.fn(),
        sendCommand: vi.fn<(command: YeastProcessorCommand) => Promise<{ accepted: boolean; error?: string }>>(() =>
            Promise.resolve({ accepted: true })
        ),
        allNotesOff: vi.fn(),
        releasePreview: vi.fn(),
        onNotesOff: vi.fn((handler: (notesOff: YeastNotesOffPayload[]) => void) => {
            notesOffHandler = handler;
            return () => {
                if (notesOffHandler === handler) {
                    notesOffHandler = null;
                }
            };
        }),
        onPreview: vi.fn((handler: (preview: YeastPreviewBlock) => void) => {
            previewHandler = handler;
            return () => {
                if (previewHandler === handler) {
                    previewHandler = null;
                }
            };
        }),
        onTerminalError: vi.fn((handler: (error: Error) => void) => {
            terminalErrorHandler = handler;
            return () => {
                if (terminalErrorHandler === handler) {
                    terminalErrorHandler = null;
                }
            };
        }),
        emitTerminalError: (error: Error) => {
            terminalErrorHandler?.(error);
        },
        emitNotesOff: (notesOff: YeastNotesOffPayload[]) => {
            notesOffHandler?.(notesOff);
        },
        emitPreview: (preview: YeastPreviewBlock) => {
            previewHandler?.(preview);
        },
        destroy: vi.fn(),
    };
}

const projectionA: YeastProcessorProjection = [
    { id: 'arp-1', type: 'arpeggiator', bypassed: false, params: { rate_denom: 8 } },
];
const projectionB: YeastProcessorProjection = [
    { id: 'filter-1', type: 'filter', bypassed: true, params: { min_note: 48 } },
];

function releaseEventKind(zeroVelocity: boolean): MidiEvent['kind'] {
    if (zeroVelocity) {
        return { type: 'noteOn', channel: 0, note: 55, velocity: 0 };
    }
    return { type: 'noteOff', channel: 0, note: 55 };
}

function makeRuntimeBlockInput(context: BaseAudioContext): RuntimeBlockInput {
    return {
        context,
        rackId: 'rack-a',
        routeId: 'track-a',
        trackId: 'track-a',
        projection: projectionA,
        events: [],
        blockStartSamples: 0,
        blockEndSamples: 128,
        transport: {
            bpm: 120,
            isPlaying: true,
            sampleRate: 48000,
            ppqPosition: 0,
            barIndex: 0,
            beatInBar: 0,
            timeSigNum: 4,
            timeSigDen: 4,
            loopEnabled: false,
            loopStartPpq: 0,
            loopEndPpq: 0,
        },
    };
}

async function loadRuntime(): Promise<typeof import('../yeastRuntime')> {
    vi.resetModules();
    return import('../yeastRuntime');
}

describe('yeastRuntime', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('aborts ordinary startup before starting a prepared worker in a new context', async () => {
        const runtime = await loadRuntime();
        const contextA = {} as BaseAudioContext;
        const contextB = {} as BaseAudioContext;
        const old = deferred<YeastWorkerResult>();
        const oldNode = makeNode(contextA);
        const node = makeNode(contextB);
        let signal: AbortSignal | undefined;
        createNode
            .mockImplementationOnce((_context: BaseAudioContext, options: { signal: AbortSignal }) => {
                signal = options.signal;
                return old.promise;
            })
            .mockImplementationOnce(() => {
                expect(signal?.aborted).toBe(true);
                return Promise.resolve(node);
            });
        const ordinary = runtime.ensureYeastRuntime({ context: contextA, projection: projectionA });
        const ticket = { isCurrent: () => true, claimColdStart: () => true, allowExtendedStartup: true };
        const prepared = runtime.processYeastRuntimeTransaction({
            ...makeRuntimeBlockInput(contextB),
            browserPlayStartup: ticket,
        });
        expect(signal?.aborted).toBe(true);
        old.resolve(oldNode);
        await expect(ordinary).resolves.toBeNull();
        await expect(prepared).resolves.toEqual([]);
        expect(oldNode.destroy).toHaveBeenCalledTimes(1);
        expect(node.processBlock).toHaveBeenCalledTimes(1);
    });

    it('keeps the shared extended claim for an audible rack after a legacy ordinary attempt', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        let claimed = false;
        const claimColdStart = vi.fn(() => {
            if (claimed) {
                return false;
            }
            claimed = true;
            return true;
        });
        const ticket = {
            isCurrent: () => true,
            claimColdStart,
            allowExtendedStartup: false,
        };
        createNode.mockRejectedValueOnce(new Error('startup timed out')).mockResolvedValueOnce(node);
        const input = makeRuntimeBlockInput(context);
        await expect(
            runtime.processYeastRuntimeTransaction({ ...input, browserPlayStartup: ticket })
        ).resolves.toBeNull();
        expect(claimColdStart).not.toHaveBeenCalled();
        expect(createNode.mock.calls[0]![1]).not.toHaveProperty('timeoutMs');
        await expect(
            runtime.processYeastRuntimeTransaction({
                ...input,
                browserPlayStartup: { ...ticket, allowExtendedStartup: true },
            })
        ).resolves.toEqual([]);
        expect(claimColdStart).toHaveBeenCalledTimes(1);
        expect(createNode).toHaveBeenCalledTimes(2);
        expect(createNode.mock.calls[1]![1]).toEqual(expect.objectContaining({ timeoutMs: 250 }));
    });

    it('keeps the shared extended claim when an audible ticket joins a pending ordinary startup', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const ordinaryStartup = deferred<YeastWorkerResult>();
        const node = makeNode(context);
        createNode.mockReturnValueOnce(ordinaryStartup.promise).mockResolvedValueOnce(node);
        let claimed = false;
        const claimColdStart = vi.fn(() => {
            if (claimed) {
                return false;
            }
            claimed = true;
            return true;
        });
        const ticket = { isCurrent: () => true, claimColdStart, allowExtendedStartup: true };
        const input = makeRuntimeBlockInput(context);

        const ordinary = runtime.ensureYeastRuntime({ context, projection: projectionA });
        expect(createNode).toHaveBeenCalledTimes(1);
        expect(createNode.mock.calls[0]![1]).not.toHaveProperty('timeoutMs');
        const joined = runtime.processYeastRuntimeTransaction({ ...input, browserPlayStartup: ticket });
        expect(claimColdStart).not.toHaveBeenCalled();
        expect(createNode).toHaveBeenCalledTimes(1);

        ordinaryStartup.reject(new Error('ordinary startup failed'));
        await expect(ordinary).resolves.toBeNull();
        await expect(joined).resolves.toBeNull();
        expect(claimColdStart).not.toHaveBeenCalled();

        await expect(runtime.processYeastRuntimeTransaction({ ...input, browserPlayStartup: ticket })).resolves.toEqual(
            []
        );
        expect(claimColdStart).toHaveBeenCalledTimes(1);
        expect(createNode).toHaveBeenCalledTimes(2);
        expect(createNode.mock.calls[1]![1]).toEqual(expect.objectContaining({ timeoutMs: 250 }));
        expect(node.processBlock).toHaveBeenCalledTimes(1);
    });

    it.each([
        { description: 'a bypassed device ticket', allowExtendedStartup: false, projection: projectionA },
        {
            description: 'a projection whose processors are all bypassed',
            allowExtendedStartup: true,
            projection: [{ ...projectionA[0]!, bypassed: true }],
        },
    ] as const)(
        'does not spend the shared extended claim on $description',
        async ({ allowExtendedStartup, projection }) => {
            const runtime = await loadRuntime();
            const context = {} as BaseAudioContext;
            const node = makeNode(context);
            let claimed = false;
            const claimColdStart = vi.fn(() => {
                if (claimed) {
                    return false;
                }
                claimed = true;
                return true;
            });
            const ticket = { isCurrent: () => true, claimColdStart, allowExtendedStartup };
            createNode.mockRejectedValueOnce(new Error('startup timed out')).mockResolvedValueOnce(node);
            const input = makeRuntimeBlockInput(context);
            await expect(
                runtime.processYeastRuntimeTransaction({ ...input, projection, browserPlayStartup: ticket })
            ).resolves.toBeNull();
            expect(claimColdStart).not.toHaveBeenCalled();
            expect(createNode.mock.calls[0]![1]).not.toHaveProperty('timeoutMs');
            await expect(
                runtime.processYeastRuntimeTransaction({
                    ...input,
                    projection: projectionA,
                    browserPlayStartup: { ...ticket, allowExtendedStartup: true },
                })
            ).resolves.toEqual([]);
            expect(claimColdStart).toHaveBeenCalledTimes(1);
            expect(createNode).toHaveBeenCalledTimes(2);
            expect(createNode.mock.calls[1]![1]).toEqual(expect.objectContaining({ timeoutMs: 250 }));
        }
    );

    it('delivers the prepared Worker transformation after adoption', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const transformed: MidiEvent[] = [
            { timeSamples: 0, kind: { type: 'noteOn', channel: 0, note: 72, velocity: 100 } },
        ];
        node.processBlock.mockResolvedValueOnce(transformed);
        createNode.mockResolvedValueOnce(node);
        const ticket = { isCurrent: () => true, claimColdStart: () => true, allowExtendedStartup: true };
        await expect(
            runtime.processYeastRuntimeTransaction({ ...makeRuntimeBlockInput(context), browserPlayStartup: ticket })
        ).resolves.toEqual(transformed);
        expect(node.setProjection).toHaveBeenCalledWith(projectionA);
        expect(createNode.mock.calls[0]![1]).toEqual(expect.objectContaining({ timeoutMs: 250 }));
    });

    it('applies a projection recorded while the prepared Worker is pending after adoption', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const pending = deferred<YeastWorkerResult>();
        const node = makeNode(context);
        createNode.mockReturnValueOnce(pending.promise);
        const ticket = { isCurrent: () => true, claimColdStart: () => true, allowExtendedStartup: true };
        const prepared = runtime.processYeastRuntimeTransaction({
            ...makeRuntimeBlockInput(context),
            browserPlayStartup: ticket,
        });

        runtime.setYeastRuntimeProjection(projectionB);
        pending.resolve(node);

        await expect(prepared).resolves.toEqual([]);
        expect(node.setProjection).toHaveBeenCalledTimes(1);
        expect(node.setProjection).toHaveBeenCalledWith(projectionB);
        expect(node.processBlock).toHaveBeenCalledTimes(1);
    });

    it('returns ordinary fallback while a prepared raw Worker is pending', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const pending = deferred<YeastWorkerResult>();
        const node = makeNode(context);
        createNode.mockReturnValueOnce(pending.promise);
        const ticket = { isCurrent: () => true, claimColdStart: () => true, allowExtendedStartup: true };
        const input = makeRuntimeBlockInput(context);
        const alreadyQueued = runtime.processYeastRuntimeTransaction(input);
        const prepared = runtime.processYeastRuntimeTransaction({ ...input, browserPlayStartup: ticket });
        const afterStage = runtime.processYeastRuntimeTransaction(input);
        await expect(alreadyQueued).resolves.toBeNull();
        await expect(afterStage).resolves.toBeNull();
        expect(createNode).toHaveBeenCalledTimes(1);
        pending.resolve(node);
        await expect(prepared).resolves.toEqual([]);
    });

    it('spends one enabled cold attempt across racks and split windows, then recovers ordinary output', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const winner = makeNode(context);
        const transformed: MidiEvent[] = [
            {
                timeSamples: 512,
                kind: { type: 'noteOn', channel: 2, note: 72, velocity: 99 },
                noteInstanceId: 'recovered',
            },
        ];
        winner.processBlock.mockResolvedValueOnce(transformed);
        createNode.mockRejectedValueOnce(new Error('startup timed out')).mockResolvedValueOnce(winner);
        let spent = false;
        const ticket = {
            isCurrent: () => true,
            claimColdStart: () => {
                if (spent) {
                    return false;
                }
                spent = true;
                return true;
            },
            allowExtendedStartup: true,
        };
        const outcomes: Array<MidiEvent[] | null> = [];
        for (const [frame, ppqPosition] of [
            [0, 0],
            [256, 4],
        ] as const) {
            for (const [rackId, trackId] of [
                ['rack-a', 'track-a'],
                ['rack-b', 'track-b'],
            ] as const) {
                const input = makeRuntimeBlockInput(context);
                outcomes.push(
                    await runtime.processYeastRuntimeTransaction({
                        ...input,
                        rackId,
                        routeId: trackId,
                        trackId,
                        blockStartSamples: frame,
                        blockEndSamples: frame + 128,
                        transport: { ...input.transport, ppqPosition },
                        browserPlayStartup: ticket,
                    })
                );
            }
        }
        expect(outcomes).toEqual([null, null, null, null]);
        expect(createNode).toHaveBeenCalledTimes(1);
        expect(createNode.mock.calls[0]![1]).toEqual(expect.objectContaining({ timeoutMs: 250 }));
        const recovery = { ...makeRuntimeBlockInput(context), blockStartSamples: 512, blockEndSamples: 640 };
        await expect(runtime.processYeastRuntimeTransaction(recovery)).resolves.toEqual(transformed);
        expect(createNode).toHaveBeenCalledTimes(2);
        expect(createNode.mock.calls[1]![1]).not.toHaveProperty('timeoutMs');
    });

    it('does not let a stale prepared Worker replace its successor', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const pending = deferred<YeastWorkerResult>();
        const staleNode = makeNode(context);
        const winner = makeNode(context);
        let current = true;
        const ticket = { isCurrent: () => current, claimColdStart: () => true, allowExtendedStartup: true };
        const transformed: MidiEvent[] = [
            { timeSamples: 11, kind: { type: 'noteOn', channel: 2, note: 72, velocity: 99 }, noteInstanceId: 'winner' },
        ];
        winner.processBlock.mockResolvedValueOnce(transformed);
        let signal: AbortSignal | undefined;
        createNode
            .mockImplementationOnce((_context: BaseAudioContext, options: { signal: AbortSignal }) => {
                signal = options.signal;
                return pending.promise;
            })
            .mockImplementationOnce(() => {
                expect(signal?.aborted).toBe(true);
                return Promise.resolve(winner);
            });
        const input = makeRuntimeBlockInput(context);
        const stale = runtime.processYeastRuntimeTransaction({ ...input, browserPlayStartup: ticket });
        current = false;
        const replacement = runtime.processYeastRuntimeTransaction(input);
        pending.resolve(staleNode);
        await expect(stale).resolves.toBeNull();
        await expect(replacement).resolves.toEqual(transformed);
        expect(staleNode.destroy).toHaveBeenCalledTimes(1);
        expect(winner.processBlock).toHaveBeenCalledTimes(1);
        expect(runtime.getYeastRuntimeStatus()).toBe('ready');
    });

    it('does not retry a cold worker when an assigned initializing node fails', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const projectionAck = deferred<void>();
        const node = makeNode(context);
        node.setProjection.mockReturnValueOnce(projectionAck.promise);
        createNode.mockResolvedValueOnce(node);
        const initializing = runtime.ensureYeastRuntime({ context, projection: projectionA });
        await vi.waitFor(() => expect(node.setProjection).toHaveBeenCalled());
        const ticket = { isCurrent: () => true, claimColdStart: () => true, allowExtendedStartup: true };
        const prepared = runtime.processYeastRuntimeTransaction({
            ...makeRuntimeBlockInput(context),
            browserPlayStartup: ticket,
        });
        projectionAck.reject(new Error('projection failed'));
        await expect(initializing).resolves.toBeNull();
        await expect(prepared).resolves.toBeNull();
        expect(createNode).toHaveBeenCalledTimes(1);
    });

    it('does not let a stale prepared projection failure damage its successor', async () => {
        const runtime = await loadRuntime();
        const oldContext = {} as BaseAudioContext;
        const newContext = {} as BaseAudioContext;
        const projectionAck = deferred<void>();
        const projectionStarted = deferred<void>();
        const oldNode = makeNode(oldContext);
        const winner = makeNode(newContext);
        oldNode.setProjection.mockImplementationOnce(() => {
            projectionStarted.resolve();
            return projectionAck.promise;
        });
        createNode.mockResolvedValueOnce(oldNode).mockResolvedValueOnce(winner);
        let current = true;
        const ticket = { isCurrent: () => current, claimColdStart: () => true, allowExtendedStartup: true };
        const old = runtime.processYeastRuntimeTransaction({
            ...makeRuntimeBlockInput(oldContext),
            browserPlayStartup: ticket,
        });
        await projectionStarted.promise;
        current = false;
        const replacement = runtime.processYeastRuntimeTransaction(makeRuntimeBlockInput(newContext));
        projectionAck.reject(new Error('late projection failure'));
        await expect(old).resolves.toBeNull();
        await expect(replacement).resolves.toEqual([]);
        expect(winner.destroy).not.toHaveBeenCalled();
        expect(runtime.getYeastRuntimeStatus()).toBe('ready');
    });

    it.each([
        { outcome: 'resolve', destroyCount: 0, status: 'ready', releases: [], panicCount: 0 },
        {
            outcome: 'reject',
            destroyCount: 1,
            status: 'uninitialized',
            releases: [[[{ trackId: 'track-a', noteOffs: [{ channel: 2, note: 64 }] }]]],
            panicCount: 1,
        },
    ] as const)(
        'does not publish a late warm Worker $outcome after cancellation',
        async ({ outcome, destroyCount, status, releases, panicCount }) => {
            const runtime = await loadRuntime();
            const context = {} as BaseAudioContext;
            const node = makeNode(context);
            createNode.mockResolvedValueOnce(node);
            await runtime.ensureYeastRuntime({ context, projection: projectionA });
            expect(runtime.getYeastRuntimeStatus()).toBe('ready');
            const releaseSink = vi.fn();
            const panicSink = vi.fn();
            runtime.setYeastRuntimeNotesOffHandler(releaseSink);
            runtime.setYeastRuntimeOutputPanicHandler(panicSink);
            node.processBlock.mockResolvedValueOnce([
                { timeSamples: 0, kind: { type: 'noteOn', channel: 2, note: 64, velocity: 96 } },
            ]);
            await runtime.processYeastRuntimeTransaction(makeRuntimeBlockInput(context));
            const pending = deferred<MidiEvent[]>();
            const started = deferred<void>();
            node.processBlock.mockImplementationOnce(() => {
                started.resolve();
                return pending.promise;
            });
            let current = true;
            const ticket = { isCurrent: () => current, claimColdStart: () => true, allowExtendedStartup: true };
            const processing = runtime.processYeastRuntimeTransaction({
                ...makeRuntimeBlockInput(context),
                browserPlayStartup: ticket,
            });
            await started.promise;
            current = false;
            if (outcome === 'resolve') {
                pending.resolve([{ timeSamples: 1, kind: { type: 'noteOn', channel: 0, note: 72, velocity: 100 } }]);
            } else {
                pending.reject(new Error('late failure'));
            }
            await expect(processing).resolves.toBeNull();
            expect(node.destroy).toHaveBeenCalledTimes(destroyCount);
            expect(runtime.getYeastRuntimeStatus()).toBe(status);
            expect(releaseSink.mock.calls).toEqual(releases);
            expect(panicSink).toHaveBeenCalledTimes(panicCount);
            const recovered = makeNode(context);
            if (outcome === 'reject') {
                createNode.mockResolvedValueOnce(recovered);
            }
            await expect(runtime.processYeastRuntimeTransaction(makeRuntimeBlockInput(context))).resolves.toEqual([]);
            expect(createNode).toHaveBeenCalledTimes(destroyCount + 1);
            expect(node.processBlock).toHaveBeenCalledTimes(2 + (1 - destroyCount));
            expect(recovered.processBlock).toHaveBeenCalledTimes(destroyCount);
            expect(runtime.getYeastRuntimeStatus()).toBe('ready');
        }
    );

    it.each([
        {
            outcome: 'ready',
            expected: [{ timeSamples: 3, kind: { type: 'noteOn', channel: 1, note: 69, velocity: 96 } }],
        },
        { outcome: 'failed', expected: null },
    ] as const)(
        'joins an ordinary startup that becomes $outcome without another Worker',
        async ({ outcome, expected }) => {
            const runtime = await loadRuntime();
            const context = {} as BaseAudioContext;
            const startup = deferred<YeastWorkerResult>();
            const node = makeNode(context);
            node.processBlock.mockResolvedValueOnce([
                { timeSamples: 3, kind: { type: 'noteOn', channel: 1, note: 69, velocity: 96 } },
            ]);
            createNode.mockReturnValueOnce(startup.promise);
            const ordinary = runtime.ensureYeastRuntime({ context, projection: projectionA });
            const claimColdStart = vi.fn(() => true);
            const ticket = { isCurrent: () => true, claimColdStart, allowExtendedStartup: true };
            const prepared = runtime.processYeastRuntimeTransaction({
                ...makeRuntimeBlockInput(context),
                browserPlayStartup: ticket,
            });
            if (outcome === 'ready') {
                startup.resolve(node);
            } else {
                startup.reject(new Error('startup failed'));
            }
            await ordinary;
            await expect(prepared).resolves.toEqual(expected);
            expect(createNode).toHaveBeenCalledTimes(1);
            expect(claimColdStart).not.toHaveBeenCalled();
        }
    );

    it.each([
        { sinkInstalled: true, zeroVelocity: false },
        { sinkInstalled: false, zeroVelocity: true },
    ])(
        'reconciles only accepted identified releases from a stale warm reply (sink installed: $sinkInstalled, zero velocity: $zeroVelocity)',
        async ({ sinkInstalled, zeroVelocity }) => {
            const runtime = await loadRuntime();
            const context = {} as BaseAudioContext;
            const node = makeNode(context);
            const releases = vi.fn();
            const panic = vi.fn();
            createNode.mockResolvedValueOnce(node);
            await runtime.ensureYeastRuntime({ context, projection: projectionA });
            if (sinkInstalled) {
                runtime.setYeastRuntimeNotesOffHandler(releases);
            }
            runtime.setYeastRuntimeOutputPanicHandler(panic);
            node.processBlock.mockResolvedValueOnce([
                {
                    timeSamples: 1,
                    trackId: 'track-a',
                    noteInstanceId: 'old',
                    kind: { type: 'noteOn', channel: 0, note: 55, velocity: 100 },
                },
                {
                    timeSamples: 2,
                    trackId: 'track-a',
                    noteInstanceId: 'new',
                    kind: { type: 'noteOn', channel: 0, note: 55, velocity: 100 },
                },
                {
                    timeSamples: 3,
                    trackId: 'track-b',
                    noteInstanceId: 'sibling',
                    kind: { type: 'noteOn', channel: 0, note: 55, velocity: 100 },
                },
            ]);
            await runtime.processYeastRuntimeTransaction(makeRuntimeBlockInput(context));
            const pending = deferred<MidiEvent[]>();
            const started = deferred<void>();
            node.processBlock.mockImplementationOnce(() => {
                started.resolve();
                return pending.promise;
            });
            let current = true;
            const ticket = { isCurrent: () => current, claimColdStart: () => true, allowExtendedStartup: true };
            const stale = runtime.processYeastRuntimeTransaction({
                ...makeRuntimeBlockInput(context),
                browserPlayStartup: ticket,
            });
            await started.promise;
            current = false;
            const recovered: MidiEvent = {
                timeSamples: 5500,
                trackId: 'track-a',
                noteInstanceId: 'recovered',
                kind: { type: 'noteOn', channel: 0, note: 67, velocity: 100 },
            };
            node.processBlock.mockResolvedValueOnce([recovered]);
            const ordinary = runtime.processYeastRuntimeTransaction(makeRuntimeBlockInput(context));
            pending.resolve([
                {
                    timeSamples: 5398,
                    trackId: 'track-a',
                    noteInstanceId: 'old',
                    kind: { type: 'noteOn', channel: 0, note: 55, velocity: 100 },
                },
                {
                    timeSamples: 5399,
                    trackId: 'track-a',
                    noteInstanceId: 'old',
                    kind: releaseEventKind(zeroVelocity),
                },
                {
                    timeSamples: 5400,
                    trackId: 'track-a',
                    noteInstanceId: 'old',
                    kind: { type: 'noteOff', channel: 0, note: 55 },
                },
                {
                    timeSamples: 5401,
                    trackId: 'track-a',
                    noteInstanceId: 'old',
                    kind: { type: 'noteOff', channel: 0, note: 55 },
                },
                {
                    timeSamples: 5402,
                    trackId: 'track-a',
                    noteInstanceId: 'unknown',
                    kind: { type: 'noteOff', channel: 0, note: 55 },
                },
                {
                    timeSamples: 5403,
                    trackId: 'track-a',
                    noteInstanceId: 'speculative',
                    kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 },
                },
                {
                    timeSamples: 5404,
                    trackId: 'track-a',
                    noteInstanceId: 'speculative',
                    kind: { type: 'noteOn', channel: 0, note: 60, velocity: 0 },
                },
            ]);
            await expect(stale).resolves.toBeNull();
            await expect(ordinary).resolves.toEqual([recovered]);
            runtime.setYeastRuntimeNotesOffHandler(releases);
            expect(releases).toHaveBeenCalledExactlyOnceWith([
                { trackId: 'track-a', noteOffs: [{ channel: 0, note: 55, noteInstanceId: 'old', sampleFrame: 5399 }] },
            ]);
            expect(panic).not.toHaveBeenCalled();
            node.allNotesOff.mockImplementationOnce(async () => {
                node.emitNotesOff([
                    {
                        trackId: 'track-a',
                        noteOffs: [{ channel: 0, note: 55, noteInstanceId: 'new', sampleFrame: 6000 }],
                    },
                    {
                        trackId: 'track-b',
                        noteOffs: [{ channel: 0, note: 55, noteInstanceId: 'sibling', sampleFrame: 6000 }],
                    },
                    {
                        trackId: 'track-a',
                        noteOffs: [{ channel: 0, note: 67, noteInstanceId: 'recovered', sampleFrame: 6000 }],
                    },
                ]);
            });
            await runtime.sendYeastRuntimeAllNotesOff(6000);
            await runtime.sendYeastRuntimeAllNotesOff(6100);
            runtime.destroyYeastRuntime();
            expect(releases).toHaveBeenCalledTimes(2);
            expect(releases).toHaveBeenLastCalledWith([
                { trackId: 'track-a', noteOffs: [{ channel: 0, note: 55, noteInstanceId: 'new', sampleFrame: 6000 }] },
                {
                    trackId: 'track-b',
                    noteOffs: [{ channel: 0, note: 55, noteInstanceId: 'sibling', sampleFrame: 6000 }],
                },
                {
                    trackId: 'track-a',
                    noteOffs: [{ channel: 0, note: 67, noteInstanceId: 'recovered', sampleFrame: 6000 }],
                },
            ]);
            expect(panic).not.toHaveBeenCalled();
        }
    );

    it('settles only prior anonymous voices when stale attacks share their pitch', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const releases = vi.fn();
        createNode.mockResolvedValueOnce(node);
        await runtime.ensureYeastRuntime({ context, projection: projectionA });
        runtime.setYeastRuntimeNotesOffHandler(releases);
        const on: MidiEvent = {
            timeSamples: 1,
            trackId: 'track-a',
            kind: { type: 'noteOn', channel: 0, note: 55, velocity: 100 },
        };
        node.processBlock.mockResolvedValueOnce([on, on]);
        await runtime.processYeastRuntimeTransaction(makeRuntimeBlockInput(context));
        const pending = deferred<MidiEvent[]>();
        const started = deferred<void>();
        node.processBlock.mockImplementationOnce(() => {
            started.resolve();
            return pending.promise;
        });
        let current = true;
        const stale = runtime.processYeastRuntimeTransaction({
            ...makeRuntimeBlockInput(context),
            browserPlayStartup: { isCurrent: () => current, claimColdStart: () => true, allowExtendedStartup: true },
        });
        await started.promise;
        current = false;
        pending.resolve([
            { ...on, timeSamples: 10 },
            { timeSamples: 11, trackId: 'track-a', kind: { type: 'noteOff', channel: 0, note: 55 } },
            { timeSamples: 12, trackId: 'track-a', kind: { type: 'noteOn', channel: 0, note: 55, velocity: 0 } },
            { timeSamples: 13, trackId: 'track-a', kind: { type: 'noteOff', channel: 0, note: 55 } },
        ]);
        await expect(stale).resolves.toBeNull();
        expect(releases).toHaveBeenCalledExactlyOnceWith([
            {
                trackId: 'track-a',
                noteOffs: [
                    { channel: 0, note: 55, sampleFrame: 11 },
                    { channel: 0, note: 55, sampleFrame: 12 },
                ],
            },
        ]);
        runtime.destroyYeastRuntime();
        expect(releases).toHaveBeenCalledTimes(1);
    });

    it('does not settle a different identity or an anonymous voice for a tagged off', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const releases = vi.fn();
        createNode.mockResolvedValueOnce(node);
        await runtime.ensureYeastRuntime({ context, projection: projectionA });
        runtime.setYeastRuntimeNotesOffHandler(releases);
        node.processBlock.mockResolvedValueOnce([
            { timeSamples: 1, trackId: 'track-a', kind: { type: 'noteOn', channel: 0, note: 55, velocity: 100 } },
            {
                timeSamples: 2,
                trackId: 'track-a',
                noteInstanceId: 'kept',
                kind: { type: 'noteOn', channel: 0, note: 55, velocity: 100 },
            },
            {
                timeSamples: 3,
                trackId: 'track-a',
                noteInstanceId: 'unknown',
                kind: { type: 'noteOff', channel: 0, note: 55 },
            },
        ]);
        await runtime.processYeastRuntimeTransaction(makeRuntimeBlockInput(context));
        node.emitNotesOff([{ trackId: 'track-a', noteOffs: [{ channel: 0, note: 55, noteInstanceId: 'unknown' }] }]);
        releases.mockClear();
        runtime.destroyYeastRuntime();
        expect(releases).toHaveBeenCalledExactlyOnceWith([
            {
                trackId: 'track-a',
                noteOffs: [
                    { channel: 0, note: 55 },
                    { channel: 0, note: 55, noteInstanceId: 'kept' },
                ],
            },
        ]);
    });

    it('settles the remaining accepted identity at the worker panic ACK frame after a non-FIFO off', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const releases = vi.fn();
        const panic = vi.fn();
        createNode.mockResolvedValueOnce(node);
        await runtime.ensureYeastRuntime({ context, projection: projectionA });
        runtime.setYeastRuntimeNotesOffHandler(releases);
        runtime.setYeastRuntimeOutputPanicHandler(panic);

        const attack = (id: string): MidiEvent => ({
            timeSamples: 1,
            trackId: 'track-a',
            noteInstanceId: id,
            kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 },
        });
        node.processBlock.mockResolvedValueOnce([attack('a'), attack('b')]);
        await runtime.processYeastRuntimeTransaction(makeRuntimeBlockInput(context));
        node.processBlock.mockResolvedValueOnce([
            {
                timeSamples: 128,
                trackId: 'track-a',
                noteInstanceId: 'b',
                kind: { type: 'noteOff', channel: 0, note: 60 },
            },
        ]);
        await runtime.processYeastRuntimeTransaction(makeRuntimeBlockInput(context));

        node.allNotesOff.mockImplementationOnce(async () => {
            node.emitNotesOff([
                { trackId: 'track-a', noteOffs: [{ channel: 0, note: 60, noteInstanceId: 'b', sampleFrame: 256 }] },
            ]);
        });
        await runtime.sendYeastRuntimeAllNotesOff(256);
        expect(releases).toHaveBeenCalledExactlyOnceWith([
            { trackId: 'track-a', noteOffs: [{ channel: 0, note: 60, noteInstanceId: 'a', sampleFrame: 256 }] },
        ]);
        runtime.destroyYeastRuntime();
        expect(releases).toHaveBeenCalledTimes(1);
        expect(panic).not.toHaveBeenCalled();
    });

    it('does not forward worker note-offs for never-delivered or anonymous speculative voices', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const releases = vi.fn();
        const panic = vi.fn();
        createNode.mockResolvedValueOnce(node);
        await runtime.ensureYeastRuntime({ context, projection: projectionA });
        runtime.setYeastRuntimeNotesOffHandler(releases);
        runtime.setYeastRuntimeOutputPanicHandler(panic);

        node.processBlock.mockResolvedValueOnce([
            {
                timeSamples: 1,
                trackId: 'track-a',
                noteInstanceId: 'kept',
                kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 },
            },
        ]);
        await runtime.processYeastRuntimeTransaction(makeRuntimeBlockInput(context));
        node.emitNotesOff([
            {
                trackId: 'track-a',
                noteOffs: [
                    { channel: 0, note: 60, noteInstanceId: 'never-delivered' },
                    { channel: 0, note: 60 },
                ],
            },
        ]);
        expect(releases).not.toHaveBeenCalled();

        node.emitNotesOff([
            {
                trackId: 'track-a',
                noteOffs: [{ channel: 0, note: 60, noteInstanceId: 'kept', sampleFrame: 32 }],
            },
        ]);
        expect(releases).toHaveBeenCalledExactlyOnceWith([
            { trackId: 'track-a', noteOffs: [{ channel: 0, note: 60, noteInstanceId: 'kept', sampleFrame: 32 }] },
        ]);
        runtime.destroyYeastRuntime();
        expect(releases).toHaveBeenCalledTimes(1);
        expect(panic).not.toHaveBeenCalled();
    });

    it('consumes one active anonymous voice per worker note-off', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const releases = vi.fn();
        const panic = vi.fn();
        createNode.mockResolvedValueOnce(node);
        await runtime.ensureYeastRuntime({ context, projection: projectionA });
        runtime.setYeastRuntimeNotesOffHandler(releases);
        runtime.setYeastRuntimeOutputPanicHandler(panic);

        node.processBlock.mockResolvedValueOnce([
            {
                timeSamples: 1,
                trackId: 'track-a',
                kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 },
            },
            {
                timeSamples: 2,
                trackId: 'track-a',
                kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 },
            },
        ]);
        await runtime.processYeastRuntimeTransaction(makeRuntimeBlockInput(context));
        node.emitNotesOff([
            {
                trackId: 'track-a',
                noteOffs: [
                    { channel: 0, note: 60, sampleFrame: 10 },
                    { channel: 0, note: 60, sampleFrame: 11 },
                    { channel: 0, note: 60, sampleFrame: 12 },
                ],
            },
        ]);
        expect(releases).toHaveBeenCalledExactlyOnceWith([
            {
                trackId: 'track-a',
                noteOffs: [
                    { channel: 0, note: 60, sampleFrame: 10 },
                    { channel: 0, note: 60, sampleFrame: 11 },
                ],
            },
        ]);
        runtime.destroyYeastRuntime();
        expect(releases).toHaveBeenCalledTimes(1);
        expect(panic).not.toHaveBeenCalled();
    });

    it('defers residual release until the panic ACK and flushes it once when the sink is installed', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const releases = vi.fn();
        const ack = deferred<void>();
        const started = deferred<void>();
        createNode.mockResolvedValueOnce(node);
        await runtime.ensureYeastRuntime({ context, projection: projectionA });
        node.processBlock.mockResolvedValueOnce([
            {
                timeSamples: 1,
                trackId: 'track-a',
                noteInstanceId: 'held',
                kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 },
            },
        ]);
        await runtime.processYeastRuntimeTransaction(makeRuntimeBlockInput(context));

        node.allNotesOff.mockImplementationOnce(() => {
            started.resolve();
            return ack.promise;
        });
        const panic = runtime.sendYeastRuntimeAllNotesOff(256);
        await started.promise;
        expect(releases).not.toHaveBeenCalled();
        ack.resolve();
        await panic;
        runtime.setYeastRuntimeNotesOffHandler(releases);
        runtime.setYeastRuntimeNotesOffHandler(releases);
        expect(releases).toHaveBeenCalledExactlyOnceWith([
            { trackId: 'track-a', noteOffs: [{ channel: 0, note: 60, noteInstanceId: 'held', sampleFrame: 256 }] },
        ]);
    });

    it('does not retain duplicate attacks with the same identified voice key', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const releases = vi.fn();
        const panic = vi.fn();
        createNode.mockResolvedValueOnce(node);
        await runtime.ensureYeastRuntime({ context, projection: projectionA });
        runtime.setYeastRuntimeNotesOffHandler(releases);
        runtime.setYeastRuntimeOutputPanicHandler(panic);

        const attack: MidiEvent = {
            timeSamples: 1,
            trackId: 'track-a',
            noteInstanceId: 'a',
            kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 },
        };
        node.processBlock.mockResolvedValueOnce([
            attack,
            attack,
            { ...attack, timeSamples: 2, kind: { type: 'noteOff', channel: 0, note: 60 } },
        ]);
        await runtime.processYeastRuntimeTransaction(makeRuntimeBlockInput(context));
        runtime.destroyYeastRuntime();
        expect(releases).not.toHaveBeenCalled();
        expect(panic).not.toHaveBeenCalled();
    });

    it('retires a prepared worker whose projection completes after same-context cancellation', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const projection = deferred<void>();
        const started = deferred<void>();
        node.setProjection.mockImplementationOnce(() => {
            started.resolve();
            return projection.promise;
        });
        createNode.mockResolvedValueOnce(node);
        let current = true;
        const ticket = { isCurrent: () => current, claimColdStart: () => true, allowExtendedStartup: true };
        const processing = runtime.processYeastRuntimeTransaction({
            ...makeRuntimeBlockInput(context),
            browserPlayStartup: ticket,
        });
        await started.promise;
        current = false;
        projection.resolve();
        await expect(processing).resolves.toBeNull();
        expect(node.destroy).toHaveBeenCalledTimes(1);
        expect(node.processBlock).not.toHaveBeenCalled();
        expect(runtime.getYeastRuntimeStatus()).toBe('uninitialized');
        const replacement = makeNode(context);
        createNode.mockResolvedValueOnce(replacement);
        await expect(runtime.processYeastRuntimeTransaction(makeRuntimeBlockInput(context))).resolves.toEqual([]);
        expect(runtime.getYeastRuntimeStatus()).toBe('ready');
    });

    it('retires a prepared worker on panic before it is live and keeps the panic off its successor', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const pending = deferred<YeastWorkerResult>();
        const staleNode = makeNode(context);
        const successor = makeNode(context);
        const transformed: MidiEvent[] = [
            { timeSamples: 0, kind: { type: 'noteOn', channel: 0, note: 72, velocity: 100 } },
        ];
        successor.processBlock.mockResolvedValueOnce(transformed);
        let signal: AbortSignal | undefined;
        createNode
            .mockImplementationOnce((_context: BaseAudioContext, options: { signal: AbortSignal }) => {
                signal = options.signal;
                return pending.promise;
            })
            .mockResolvedValueOnce(successor);
        let current = true;
        const firstTicket = {
            isCurrent: () => current,
            claimColdStart: () => true,
            allowExtendedStartup: true,
        };
        const prepared = runtime.processYeastRuntimeTransaction({
            ...makeRuntimeBlockInput(context),
            browserPlayStartup: firstTicket,
        });
        await vi.waitFor(() => expect(createNode).toHaveBeenCalledTimes(1));

        await runtime.sendYeastRuntimeAllNotesOff(256);
        expect(signal?.aborted).toBe(true);

        current = false;
        pending.resolve(staleNode);
        await expect(prepared).resolves.toBeNull();
        expect(staleNode.destroy).toHaveBeenCalledTimes(1);

        const secondTicket = {
            isCurrent: () => true,
            claimColdStart: () => true,
            allowExtendedStartup: true,
        };
        await expect(
            runtime.processYeastRuntimeTransaction({
                ...makeRuntimeBlockInput(context),
                browserPlayStartup: secondTicket,
            })
        ).resolves.toEqual(transformed);
        expect(successor.processBlock).toHaveBeenCalledTimes(1);
        expect(successor.allNotesOff).not.toHaveBeenCalled();
        expect(runtime.getYeastRuntimeStatus()).toBe('ready');
    });

    it('accepts a prepared output note once and keeps it out of settlement until its accepted emission', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const onNotesOff = vi.fn();
        const preparedNote: MidiEvent[] = [
            {
                timeSamples: 0,
                trackId: 'track-a',
                kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 },
            },
        ];
        node.processBlock.mockResolvedValueOnce(preparedNote).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
        createNode.mockResolvedValueOnce(node);
        runtime.setYeastRuntimeNotesOffHandler(onNotesOff);
        const firstTicket = { isCurrent: () => true, claimColdStart: () => true, allowExtendedStartup: true };
        await expect(
            runtime.processYeastRuntimeTransaction({
                ...makeRuntimeBlockInput(context),
                browserPlayStartup: firstTicket,
            })
        ).resolves.toEqual(preparedNote);
        await expect(
            runtime.processYeastRuntimeTransaction({
                ...makeRuntimeBlockInput(context),
                rackId: 'rack-b',
                routeId: 'track-b',
                trackId: 'track-b',
                projection: projectionB,
                browserPlayStartup: { isCurrent: () => true, claimColdStart: () => true, allowExtendedStartup: true },
            })
        ).resolves.toEqual([]);
        expect(onNotesOff).not.toHaveBeenCalled();

        await runtime.sendYeastRuntimeAllNotesOff(128);
        expect(onNotesOff).not.toHaveBeenCalled();

        const { acceptYeastPreparedOutputNotes } =
            await import('../../useCases/yeastSchedulingBridge/acceptYeastPreparedOutputNotes');
        acceptYeastPreparedOutputNotes(preparedNote, 'track-a', firstTicket);
        acceptYeastPreparedOutputNotes(preparedNote, 'track-a', firstTicket);

        await expect(runtime.processYeastRuntimeTransaction(makeRuntimeBlockInput(context))).resolves.toEqual([]);
        expect(onNotesOff).toHaveBeenCalledExactlyOnceWith([
            { trackId: 'track-a', noteOffs: [{ channel: 0, note: 60 }] },
        ]);
    });

    it('does not accept prepared outputs once their startup witness is no longer current', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const onNotesOff = vi.fn();
        const preparedNote: MidiEvent[] = [
            {
                timeSamples: 0,
                trackId: 'track-a',
                noteInstanceId: 'prepared-a',
                kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 },
            },
        ];
        node.processBlock.mockResolvedValueOnce(preparedNote).mockResolvedValueOnce([]);
        createNode.mockResolvedValueOnce(node);
        runtime.setYeastRuntimeNotesOffHandler(onNotesOff);
        let current = true;
        const ticket = { isCurrent: () => current, claimColdStart: () => true, allowExtendedStartup: true };
        await expect(
            runtime.processYeastRuntimeTransaction({
                ...makeRuntimeBlockInput(context),
                browserPlayStartup: ticket,
            })
        ).resolves.toEqual(preparedNote);

        current = false;
        const { acceptYeastPreparedOutputNotes } =
            await import('../../useCases/yeastSchedulingBridge/acceptYeastPreparedOutputNotes');
        acceptYeastPreparedOutputNotes(preparedNote, 'track-a', ticket);

        await expect(
            runtime.processYeastRuntimeTransaction({
                ...makeRuntimeBlockInput(context),
                projection: projectionB,
            })
        ).resolves.toEqual([]);
        expect(onNotesOff).not.toHaveBeenCalled();
    });

    it('records a later current acceptance after an earlier stale one for the same prepared startup', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const onNotesOff = vi.fn();
        const preparedNote: MidiEvent[] = [
            {
                timeSamples: 0,
                trackId: 'track-a',
                noteInstanceId: 'prepared-a',
                kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 },
            },
        ];
        node.processBlock.mockResolvedValueOnce(preparedNote);
        createNode.mockResolvedValueOnce(node);
        runtime.setYeastRuntimeNotesOffHandler(onNotesOff);
        let current = true;
        const ticket = { isCurrent: () => current, claimColdStart: () => true, allowExtendedStartup: true };
        await expect(
            runtime.processYeastRuntimeTransaction({
                ...makeRuntimeBlockInput(context),
                browserPlayStartup: ticket,
            })
        ).resolves.toEqual(preparedNote);

        const { acceptYeastPreparedOutputNotes } =
            await import('../../useCases/yeastSchedulingBridge/acceptYeastPreparedOutputNotes');
        current = false;
        acceptYeastPreparedOutputNotes(preparedNote, 'track-a', ticket);
        current = true;
        acceptYeastPreparedOutputNotes(preparedNote, 'track-a', ticket);

        await runtime.sendYeastRuntimeAllNotesOff(128);
        expect(onNotesOff).toHaveBeenCalledExactlyOnceWith([
            {
                trackId: 'track-a',
                noteOffs: [{ channel: 0, note: 60, noteInstanceId: 'prepared-a', sampleFrame: 128 }],
            },
        ]);
    });

    it('retries a ticket transaction once when its skipped cold admission outlived a same-context generation', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const firstNode = makeNode(context);
        const secondNode = makeNode(context);
        const firstProjection = deferred<void>();
        const projectionStarted = deferred<void>();
        const processed: MidiEvent[] = [
            { timeSamples: 0, kind: { type: 'noteOn', channel: 0, note: 67, velocity: 100 } },
        ];
        firstNode.setProjection.mockImplementationOnce(() => {
            projectionStarted.resolve();
            return firstProjection.promise;
        });
        secondNode.processBlock.mockResolvedValueOnce(processed);
        createNode.mockResolvedValueOnce(firstNode).mockResolvedValueOnce(secondNode);
        let firstCurrent = true;
        const firstTicket = {
            isCurrent: () => firstCurrent,
            claimColdStart: () => true,
            allowExtendedStartup: true,
        };
        const first = runtime.processYeastRuntimeTransaction({
            ...makeRuntimeBlockInput(context),
            browserPlayStartup: firstTicket,
        });
        await projectionStarted.promise;
        firstCurrent = false;

        let secondClaimed = false;
        const secondTicket = {
            isCurrent: () => true,
            claimColdStart: vi.fn(() => {
                if (secondClaimed) {
                    return false;
                }
                secondClaimed = true;
                return true;
            }),
            allowExtendedStartup: true,
        };
        const second = runtime.processYeastRuntimeTransaction({
            ...makeRuntimeBlockInput(context),
            browserPlayStartup: secondTicket,
        });
        firstProjection.resolve();

        await expect(first).resolves.toBeNull();
        await expect(second).resolves.toEqual(processed);
        expect(firstNode.destroy).toHaveBeenCalledTimes(1);
        expect(secondNode.destroy).not.toHaveBeenCalled();
        expect(createNode).toHaveBeenCalledTimes(2);
        expect(createNode.mock.calls[1]![1]).toEqual(expect.objectContaining({ timeoutMs: 250 }));
        expect(secondTicket.claimColdStart).toHaveBeenCalledTimes(1);
        expect(firstNode.processBlock).not.toHaveBeenCalled();
        expect(secondNode.processBlock).toHaveBeenCalledTimes(1);
        expect(runtime.getYeastRuntimeStatus()).toBe('ready');
    });

    it('retires a prepared node when its witness expires between projection completion and ready promotion', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const projection = deferred<void>();
        const started = deferred<void>();
        const node = makeNode(context);
        node.setProjection.mockImplementationOnce(() => {
            started.resolve();
            return projection.promise;
        });
        createNode.mockResolvedValueOnce(node);
        let current = true;
        const staleStatuses: string[] = [];
        const ticket = {
            isCurrent: () => {
                if (!current) {
                    staleStatuses.push(runtime.getYeastRuntimeStatus());
                }
                return current;
            },
            claimColdStart: () => true,
            allowExtendedStartup: true,
        };
        const processing = runtime.processYeastRuntimeTransaction({
            ...makeRuntimeBlockInput(context),
            browserPlayStartup: ticket,
        });
        await started.promise;
        projection.resolve();
        queueMicrotask(() => {
            current = false;
        });
        await expect(processing).resolves.toBeNull();
        expect(node.destroy).toHaveBeenCalledTimes(1);
        expect(node.processBlock).not.toHaveBeenCalled();
        expect(staleStatuses.length).toBeGreaterThan(0);
        expect(staleStatuses).not.toContain('ready');
        expect(runtime.getYeastRuntimeStatus()).toBe('uninitialized');
    });

    it('retires a prepared node when its witness expires during a held panic', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const projection = deferred<void>();
        const panic = deferred<void>();
        node.setProjection.mockReturnValueOnce(projection.promise);
        node.allNotesOff.mockReturnValueOnce(panic.promise);
        createNode.mockResolvedValueOnce(node);
        let current = true;
        const ticket = { isCurrent: () => current, claimColdStart: () => true, allowExtendedStartup: true };
        const processing = runtime.processYeastRuntimeTransaction({
            ...makeRuntimeBlockInput(context),
            browserPlayStartup: ticket,
        });
        await vi.waitFor(() => expect(node.setProjection).toHaveBeenCalled());
        await runtime.sendYeastRuntimeAllNotesOff(128);
        projection.resolve();
        await vi.waitFor(() => expect(node.allNotesOff).toHaveBeenCalled());
        current = false;
        panic.resolve();
        await expect(processing).resolves.toBeNull();
        expect(node.destroy).toHaveBeenCalledTimes(1);
        expect(node.processBlock).not.toHaveBeenCalled();
        expect(runtime.getYeastRuntimeStatus()).toBe('uninitialized');
        const replacement = makeNode(context);
        createNode.mockResolvedValueOnce(replacement);
        await expect(runtime.processYeastRuntimeTransaction(makeRuntimeBlockInput(context))).resolves.toEqual([]);
        expect(runtime.getYeastRuntimeStatus()).toBe('ready');
    });

    it('does not publish a replaced prepared node ready after its pending panic settles', async () => {
        const runtime = await loadRuntime();
        const oldContext = {} as BaseAudioContext;
        const newContext = {} as BaseAudioContext;
        const projection = deferred<void>();
        const panic = deferred<void>();
        const winnerProjection = deferred<void>();
        const oldNode = makeNode(oldContext);
        const winner = makeNode(newContext);
        oldNode.setProjection.mockReturnValueOnce(projection.promise);
        oldNode.allNotesOff.mockReturnValueOnce(panic.promise);
        winner.setProjection.mockReturnValueOnce(winnerProjection.promise);
        createNode.mockResolvedValueOnce(oldNode).mockResolvedValueOnce(winner);
        let current = true;
        const ticket = { isCurrent: () => current, claimColdStart: () => true, allowExtendedStartup: true };
        const old = runtime.processYeastRuntimeTransaction({
            ...makeRuntimeBlockInput(oldContext),
            browserPlayStartup: ticket,
        });
        await vi.waitFor(() => expect(oldNode.setProjection).toHaveBeenCalled());
        await runtime.sendYeastRuntimeAllNotesOff(128);
        projection.resolve();
        await vi.waitFor(() => expect(oldNode.allNotesOff).toHaveBeenCalled());
        current = false;
        const replacement = runtime.processYeastRuntimeTransaction(makeRuntimeBlockInput(newContext));
        panic.resolve();
        await expect(old).resolves.toBeNull();
        await vi.waitFor(() => expect(winner.setProjection).toHaveBeenCalled());
        expect(runtime.getYeastRuntimeStatus()).toBe('initializing');
        expect(winner.processBlock).not.toHaveBeenCalled();
        winnerProjection.resolve();
        await expect(replacement).resolves.toEqual([]);
        expect(winner.destroy).not.toHaveBeenCalled();
        expect(runtime.getYeastRuntimeStatus()).toBe('ready');
    });

    it('replays the latest projection when lazy worker initialization resolves', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const pending = deferred<YeastWorkerResult>();
        const node = makeNode(context);
        createNode.mockReturnValueOnce(pending.promise);

        runtime.setYeastRuntimeProjection(projectionA);
        const initialization = runtime.ensureYeastRuntime({ context, projection: projectionA });
        runtime.setYeastRuntimeProjection(projectionB);
        pending.resolve(node);

        await expect(initialization).resolves.toBe(node);
        expect(node.setProjection).toHaveBeenCalledTimes(1);
        expect(node.setProjection).toHaveBeenCalledWith(projectionB);
    });

    it('forwards route preservation through a runtime transaction', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        createNode.mockResolvedValueOnce(node);
        const input = { ...makeRuntimeBlockInput(context), preserveInputTrackIds: true };

        await (runtime as RuntimeWithTransaction).processYeastRuntimeTransaction(input);

        expect(node.processBlock).toHaveBeenCalledWith(
            input.events,
            input.blockStartSamples,
            input.blockEndSamples,
            expect.objectContaining(input.transport),
            input.trackId,
            false,
            input.rackId,
            input.routeId,
            0,
            true
        );
    });

    it('does not publish ready before projection execution is acknowledged', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const pendingProjection = deferred<void>();
        const node = makeNode(context);
        node.setProjection.mockReturnValueOnce(pendingProjection.promise);
        createNode.mockResolvedValueOnce(node);

        const initialization = runtime.ensureYeastRuntime({ context, projection: projectionA });
        let settled = false;
        void initialization.then(() => {
            settled = true;
            return undefined;
        });
        await Promise.resolve();
        await Promise.resolve();

        expect(settled).toBe(false);
        expect(runtime.getYeastRuntimeStatus()).toBe('initializing');

        pendingProjection.resolve();
        await expect(initialization).resolves.toBe(node);
        expect(runtime.getYeastRuntimeStatus()).toBe('ready');
    });

    it.each(['processYeastRuntimeBlock', 'processYeastRuntimeTransaction'] as const)(
        '%s publishes the beat-zero preview on the first block of a new transport epoch',
        async (processBlock) => {
            const runtime = await loadRuntime();
            const { yeastPreviewTap } = await import('../yeastPreviewTap');
            const context = {} as BaseAudioContext;
            const node = makeNode(context);
            const input = makeRuntimeBlockInput(context);
            const previewScope = { rackId: 'rack-a', routeId: 'track-a', trackId: 'track-a' };
            yeastPreviewTap.setEnabled(previewScope, false);
            yeastPreviewTap.setEnabled(previewScope, true);
            createNode.mockResolvedValueOnce(node);
            await runtime.ensureYeastRuntime({ context, projection: projectionA });

            const previousCaptureEpoch = yeastPreviewTap.getCaptureState(previewScope).captureEpoch;
            await runtime[processBlock]({
                ...input,
                blockStartSamples: 24000,
                blockEndSamples: 24128,
                transport: { ...input.transport, ppqPosition: 1, beatInBar: 1 },
            });
            const previousRuntimeEpoch = node.processBlock.mock.lastCall?.[3].discontinuityEpoch;
            expect(previousRuntimeEpoch).toBeTypeOf('number');
            expect(node.processBlock.mock.lastCall?.[8]).toBe(previousCaptureEpoch);

            const events: MidiEvent[] = [
                { timeSamples: 0, trackId: 'track-a', kind: { type: 'noteOn', channel: 0, note: 60, velocity: 90 } },
            ];
            const preview: Omit<YeastPreviewBlock, 'captureEpoch'> = {
                ...previewScope,
                projectionVersion: 1,
                reset: false,
                records: [
                    {
                        ...previewScope,
                        eventId: 1,
                        projectionVersion: 1,
                        phase: 'closed',
                        beatTime: 0,
                        durationBeats: 0.5,
                        pitch: 60,
                        velocity: 90,
                        probability: null,
                        realized: true,
                        processorId: 'arp-1',
                        bypassed: false,
                        failed: false,
                    },
                ],
                provenance: [{ processorId: 'arp-1', bypassed: false, failed: false, eventCount: 1 }],
                droppedEvents: 0,
            };
            node.processBlock.mockImplementationOnce((...block) => {
                node.emitPreview({ ...preview, captureEpoch: block[8] ?? 0 });
                return Promise.resolve(events);
            });

            const transport = { ...input.transport, discontinuityEpoch: 41 };
            await expect(runtime[processBlock]({ ...input, events, transport })).resolves.toBe(events);
            node.emitPreview({ ...preview, captureEpoch: previousCaptureEpoch, reset: true, records: [] });

            const snapshot = yeastPreviewTap.read(previewScope);
            expect(snapshot.events).toEqual(preview.records);
            expect(snapshot.captureEpoch).not.toBe(previousCaptureEpoch);
            expect(node.releasePreview).toHaveBeenCalledWith({ ...previewScope, captureEpoch: previousCaptureEpoch });
            expect(node.processBlock).toHaveBeenLastCalledWith(
                events,
                0,
                128,
                { ...transport, discontinuityEpoch: (previousRuntimeEpoch ?? 0) + 1 },
                'track-a',
                true,
                'rack-a',
                'track-a',
                snapshot.captureEpoch,
                undefined
            );
        }
    );

    it('retires preview bindings and publishes an empty reset before panic acknowledgement', async () => {
        const runtime = await loadRuntime();
        const { yeastPreviewTap } = await import('../yeastPreviewTap');
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const scope = { rackId: 'rack-a', routeId: 'track-a', trackId: 'track-a' };
        createNode.mockResolvedValueOnce(node);
        await runtime.ensureYeastRuntime({ context, projection: projectionA });
        yeastPreviewTap.setEnabled(scope, true);
        const captureEpoch = yeastPreviewTap.getCaptureState(scope).captureEpoch;
        yeastPreviewTap.publish({
            ...scope,
            captureEpoch,
            projectionVersion: 1,
            reset: false,
            records: [],
            provenance: [{ processorId: 'arp-1', bypassed: false, failed: false, eventCount: 1 }],
            droppedEvents: 0,
        });

        await runtime.sendYeastRuntimeAllNotesOff(512);

        expect(node.releasePreview).toHaveBeenCalledWith({ ...scope, captureEpoch });
        expect(yeastPreviewTap.read(scope)).toMatchObject({ ...scope, reset: true, events: [], provenance: [] });
        expect(node.allNotesOff).toHaveBeenCalledWith(512);
    });

    it('publishes an empty preview reset on teardown even without a live runtime', async () => {
        const runtime = await loadRuntime();
        const { yeastPreviewTap } = await import('../yeastPreviewTap');
        const scope = { rackId: 'rack-a', routeId: 'track-a', trackId: 'track-a' };
        yeastPreviewTap.setEnabled(scope, true);
        const captureEpoch = yeastPreviewTap.getCaptureState(scope).captureEpoch;
        yeastPreviewTap.publish({
            ...scope,
            captureEpoch,
            projectionVersion: 1,
            reset: false,
            records: [],
            provenance: [{ processorId: 'arp-1', bypassed: false, failed: false, eventCount: 1 }],
            droppedEvents: 0,
        });

        runtime.destroyYeastRuntime();

        expect(yeastPreviewTap.read(scope)).toMatchObject({ ...scope, reset: true, events: [], provenance: [] });
    });

    it('invalidates the current runtime and releases notes when a dynamic projection rejects', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const onNotesOff = vi.fn();
        const projectionUpdate = deferred<void>();
        const error = new Error('projection acknowledgement failed');
        void projectionUpdate.promise.catch(() => undefined);
        createNode.mockResolvedValueOnce(node);

        await runtime.ensureYeastRuntime({ context, projection: projectionA });
        runtime.setYeastRuntimeNotesOffHandler(onNotesOff);
        node.setProjection.mockReturnValueOnce(projectionUpdate.promise);

        runtime.setYeastRuntimeProjection(projectionB);
        projectionUpdate.reject(error);
        await Promise.resolve();
        await Promise.resolve();

        expect(node.destroy).toHaveBeenCalledTimes(1);
        expect(onNotesOff).not.toHaveBeenCalled();
        expect(runtime.getYeastRuntimeStatus()).toBe('unavailable');
        expect(runtime.getYeastRuntimeError()).toBe(error.message);
    });

    it('does not emit unscoped notes when projection delivery fails', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const lifecycle: string[] = [];
        const onNotesOff = vi.fn();
        const error = new Error('projection post failed');
        createNode.mockResolvedValueOnce(node);

        await runtime.ensureYeastRuntime({ context, projection: projectionA });
        runtime.setYeastRuntimeNotesOffHandler(onNotesOff);
        node.destroy.mockImplementationOnce(() => {
            lifecycle.push('destroy');
        });
        node.setProjection.mockImplementationOnce(() => {
            throw error;
        });

        runtime.setYeastRuntimeProjection(projectionB);
        await flushRuntimeQueue();

        expect(onNotesOff).not.toHaveBeenCalled();
        expect(node.destroy).toHaveBeenCalledTimes(1);
        expect(lifecycle).toEqual(['destroy']);
        expect(runtime.getYeastRuntimeStatus()).toBe('unavailable');
        expect(runtime.getYeastRuntimeError()).toBe(error.message);
    });

    it('discards an old context runtime and replays the current projection to the replacement', async () => {
        const runtime = await loadRuntime();
        const contextA = {} as BaseAudioContext;
        const contextB = {} as BaseAudioContext;
        const pendingA = deferred<YeastWorkerResult>();
        const nodeA = makeNode(contextA);
        const nodeB = makeNode(contextB);
        createNode.mockReturnValueOnce(pendingA.promise).mockResolvedValueOnce(nodeB);

        runtime.setYeastRuntimeProjection(projectionA);
        const initializationA = runtime.ensureYeastRuntime({ context: contextA, projection: projectionA });
        runtime.setYeastRuntimeProjection(projectionB);
        const initializationB = runtime.ensureYeastRuntime({ context: contextB, projection: projectionB });

        pendingA.resolve(nodeA);

        await expect(initializationB).resolves.toBe(nodeB);
        await expect(initializationA).resolves.toBeNull();
        expect(nodeA.destroy).toHaveBeenCalledTimes(1);
        expect(nodeB.setProjection).toHaveBeenCalledWith(projectionB);
    });

    it('invalidates a terminally failed Worker and replaces it through the runtime', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const nodeA = makeNode(context);
        const nodeB = makeNode(context);
        const processed = [{ timeSamples: 0, kind: { type: 'noteOn' as const, channel: 0, note: 67, velocity: 100 } }];
        nodeB.processBlock.mockResolvedValueOnce(processed);
        createNode.mockResolvedValueOnce(nodeA).mockResolvedValueOnce(nodeB);

        await expect(runtime.ensureYeastRuntime({ context, projection: projectionA })).resolves.toBe(nodeA);
        expect(nodeA.onTerminalError).toHaveBeenCalledTimes(1);

        nodeA.emitTerminalError(new Error('Worker crashed'));

        expect(nodeA.destroy).toHaveBeenCalledTimes(1);
        expect(runtime.getYeastRuntimeStatus()).toBe('unavailable');
        expect(runtime.getYeastRuntimeError()).toBe('Worker crashed');

        const result = await (runtime as RuntimeWithTransaction).processYeastRuntimeTransaction({
            context,
            trackId: 'track-a',
            projection: projectionA,
            events: [],
            blockStartSamples: 0,
            blockEndSamples: 128,
            transport: {
                bpm: 120,
                isPlaying: true,
                sampleRate: 48000,
                ppqPosition: 0,
                barIndex: 0,
                beatInBar: 0,
                timeSigNum: 4,
                timeSigDen: 4,
                loopEnabled: false,
                loopStartPpq: 0,
                loopEndPpq: 0,
            },
        });

        expect(result).toEqual(processed);
        expect(createNode).toHaveBeenCalledTimes(2);
        expect(nodeB.setProjection).toHaveBeenCalledWith(projectionA);
    });

    it('releases and resets preview capture before destroying a terminally failed Worker', async () => {
        const runtime = await loadRuntime();
        const { yeastPreviewTap } = await import('../yeastPreviewTap');
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const scope = { rackId: 'rack-a', routeId: 'track-a', trackId: 'track-a' };
        const lifecycle: string[] = [];
        createNode.mockResolvedValueOnce(node);
        yeastPreviewTap.setEnabled(scope, true);
        node.releasePreview.mockImplementationOnce(() => {
            lifecycle.push('release');
        });
        node.destroy.mockImplementationOnce(() => {
            lifecycle.push('destroy');
        });

        await runtime.ensureYeastRuntime({ context, projection: projectionA });
        await (runtime as RuntimeWithTransaction).processYeastRuntimeTransaction(makeRuntimeBlockInput(context));
        const captureEpoch = yeastPreviewTap.getCaptureState(scope).captureEpoch;
        yeastPreviewTap.publish({
            ...scope,
            captureEpoch,
            projectionVersion: 1,
            reset: false,
            records: [],
            provenance: [{ processorId: 'arp-1', bypassed: false, failed: false, eventCount: 1 }],
            droppedEvents: 0,
        });

        node.emitTerminalError(new Error('Worker crashed'));

        expect(node.releasePreview).toHaveBeenCalledWith({ ...scope, captureEpoch });
        expect(yeastPreviewTap.read(scope)).toMatchObject({ ...scope, reset: true, events: [], provenance: [] });
        expect(lifecycle).toEqual(['release', 'destroy']);
    });

    it('advances the delivered semantic discontinuity epoch when a failed runtime is replaced', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const nodeA = makeNode(context);
        const nodeB = makeNode(context);
        createNode.mockResolvedValueOnce(nodeA).mockResolvedValueOnce(nodeB);
        const input = makeRuntimeBlockInput(context);
        input.transport.discontinuityEpoch = 41;

        await (runtime as RuntimeWithTransaction).processYeastRuntimeTransaction(input);
        const beforeReplacement = nodeA.processBlock.mock.calls[0]?.[3].discontinuityEpoch;
        nodeA.emitTerminalError(new Error('Worker crashed'));
        await (runtime as RuntimeWithTransaction).processYeastRuntimeTransaction(input);
        const afterReplacement = nodeB.processBlock.mock.calls[0]?.[3].discontinuityEpoch;

        expect(beforeReplacement).toEqual(expect.any(Number));
        expect(afterReplacement).toBeGreaterThan(beforeReplacement ?? 0);
    });

    it('defers only sounding output releases and panic until the host installs sinks', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        node.processBlock.mockResolvedValueOnce([
            { timeSamples: 0, kind: { type: 'cc', channel: 0, cc: 1, value: 32 } },
            { timeSamples: 1, kind: { type: 'noteOff', channel: 0, note: 70 } },
            { timeSamples: 2, kind: { type: 'noteOn', channel: 2, note: 64, velocity: 96 } },
        ]);
        createNode.mockResolvedValueOnce(node);
        await runtime.processYeastRuntimeTransaction(makeRuntimeBlockInput(context));
        node.emitTerminalError(new Error('Worker crashed'));
        const releases = vi.fn();
        const panic = vi.fn();
        runtime.setYeastRuntimeNotesOffHandler(releases);
        runtime.setYeastRuntimeNotesOffHandler(releases);
        runtime.setYeastRuntimeOutputPanicHandler(panic);
        runtime.setYeastRuntimeOutputPanicHandler(panic);
        expect(releases).toHaveBeenCalledOnce();
        expect(releases).toHaveBeenCalledWith([{ trackId: 'track-a', noteOffs: [{ channel: 2, note: 64 }] }]);
        expect(panic).toHaveBeenCalledOnce();
    });

    it('settles accepted output notes exactly once when the Worker becomes terminal', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const onNotesOff = vi.fn();
        const panicOutputNotes = vi.fn();
        node.processBlock.mockResolvedValueOnce([
            {
                timeSamples: 0,
                trackId: 'track-a',
                kind: { type: 'noteOn' as const, channel: 2, note: 67, velocity: 100 },
            },
            {
                timeSamples: 0,
                trackId: 'track-a',
                kind: { type: 'noteOn' as const, channel: 3, note: 67, velocity: 100 },
            },
        ]);
        createNode.mockResolvedValueOnce(node);

        await runtime.ensureYeastRuntime({ context, projection: projectionA });
        runtime.setYeastRuntimeNotesOffHandler(onNotesOff);
        runtime.setYeastRuntimeOutputPanicHandler(panicOutputNotes);
        await (runtime as RuntimeWithTransaction).processYeastRuntimeTransaction(makeRuntimeBlockInput(context));

        node.emitTerminalError(new Error('Worker crashed'));
        node.emitTerminalError(new Error('duplicate terminal signal'));
        runtime.destroyYeastRuntime();

        expect(onNotesOff).toHaveBeenCalledTimes(1);
        expect(onNotesOff).toHaveBeenCalledWith([
            {
                trackId: 'track-a',
                noteOffs: [
                    { channel: 2, note: 67 },
                    { channel: 3, note: 67 },
                ],
            },
        ]);
        expect(panicOutputNotes).toHaveBeenCalledTimes(1);
        expect(node.allNotesOff).not.toHaveBeenCalled();
    });

    it('does not settle an output note again after an accepted note-off', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const onNotesOff = vi.fn();
        const panicOutputNotes = vi.fn();
        node.processBlock
            .mockResolvedValueOnce([
                {
                    timeSamples: 0,
                    trackId: 'track-a',
                    kind: { type: 'noteOn' as const, channel: 2, note: 67, velocity: 100 },
                },
            ])
            .mockResolvedValueOnce([
                {
                    timeSamples: 128,
                    trackId: 'track-a',
                    kind: { type: 'noteOff' as const, channel: 2, note: 67 },
                },
            ]);
        createNode.mockResolvedValueOnce(node);
        const input = makeRuntimeBlockInput(context);

        await runtime.ensureYeastRuntime({ context, projection: projectionA });
        runtime.setYeastRuntimeNotesOffHandler(onNotesOff);
        runtime.setYeastRuntimeOutputPanicHandler(panicOutputNotes);
        await (runtime as RuntimeWithTransaction).processYeastRuntimeTransaction(input);
        await (runtime as RuntimeWithTransaction).processYeastRuntimeTransaction(input);
        node.emitTerminalError(new Error('Worker crashed after release'));

        expect(onNotesOff).not.toHaveBeenCalled();
        expect(panicOutputNotes).not.toHaveBeenCalled();
    });

    it('settles the remaining overlapping same-key output voice after one accepted Note Off', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const onNotesOff = vi.fn();
        const panicOutputNotes = vi.fn();
        node.processBlock
            .mockResolvedValueOnce([
                {
                    timeSamples: 0,
                    trackId: 'track-a',
                    kind: { type: 'noteOn' as const, channel: 2, note: 67, velocity: 100 },
                },
                {
                    timeSamples: 1,
                    trackId: 'track-a',
                    kind: { type: 'noteOn' as const, channel: 2, note: 67, velocity: 90 },
                },
            ])
            .mockResolvedValueOnce([
                {
                    timeSamples: 128,
                    trackId: 'track-a',
                    kind: { type: 'noteOff' as const, channel: 2, note: 67 },
                },
            ]);
        createNode.mockResolvedValueOnce(node);
        const input = makeRuntimeBlockInput(context);

        await runtime.ensureYeastRuntime({ context, projection: projectionA });
        runtime.setYeastRuntimeNotesOffHandler(onNotesOff);
        runtime.setYeastRuntimeOutputPanicHandler(panicOutputNotes);
        await (runtime as RuntimeWithTransaction).processYeastRuntimeTransaction(input);
        await (runtime as RuntimeWithTransaction).processYeastRuntimeTransaction(input);
        node.emitTerminalError(new Error('Worker crashed with one duplicate voice active'));

        expect(onNotesOff).toHaveBeenCalledWith([{ trackId: 'track-a', noteOffs: [{ channel: 2, note: 67 }] }]);
        expect(panicOutputNotes).toHaveBeenCalledTimes(1);
    });

    it('settles accepted output notes on explicit runtime teardown without duplicates', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const onNotesOff = vi.fn();
        const panicOutputNotes = vi.fn();
        node.processBlock.mockResolvedValueOnce([
            {
                timeSamples: 0,
                trackId: 'track-a',
                kind: { type: 'noteOn' as const, channel: 0, note: 60, velocity: 100 },
            },
        ]);
        createNode.mockResolvedValueOnce(node);

        await runtime.ensureYeastRuntime({ context, projection: projectionA });
        runtime.setYeastRuntimeNotesOffHandler(onNotesOff);
        runtime.setYeastRuntimeOutputPanicHandler(panicOutputNotes);
        await (runtime as RuntimeWithTransaction).processYeastRuntimeTransaction(makeRuntimeBlockInput(context));

        runtime.destroyYeastRuntime();
        runtime.destroyYeastRuntime();

        expect(onNotesOff).toHaveBeenCalledTimes(1);
        expect(onNotesOff).toHaveBeenCalledWith([{ trackId: 'track-a', noteOffs: [{ channel: 0, note: 60 }] }]);
        expect(panicOutputNotes).toHaveBeenCalledTimes(1);
        expect(node.destroy).toHaveBeenCalledTimes(1);
    });

    it('settles accepted output notes before replacing the AudioContext generation', async () => {
        const runtime = await loadRuntime();
        const contextA = {} as BaseAudioContext;
        const contextB = {} as BaseAudioContext;
        const nodeA = makeNode(contextA);
        const nodeB = makeNode(contextB);
        const onNotesOff = vi.fn();
        const panicOutputNotes = vi.fn();
        nodeA.processBlock.mockResolvedValueOnce([
            {
                timeSamples: 0,
                trackId: 'track-a',
                kind: { type: 'noteOn' as const, channel: 3, note: 69, velocity: 100 },
            },
        ]);
        createNode.mockResolvedValueOnce(nodeA).mockResolvedValueOnce(nodeB);

        await runtime.ensureYeastRuntime({ context: contextA, projection: projectionA });
        runtime.setYeastRuntimeNotesOffHandler(onNotesOff);
        runtime.setYeastRuntimeOutputPanicHandler(panicOutputNotes);
        await (runtime as RuntimeWithTransaction).processYeastRuntimeTransaction(makeRuntimeBlockInput(contextA));

        await runtime.ensureYeastRuntime({ context: contextB, projection: projectionB });
        nodeA.emitNotesOff([{ trackId: 'track-a', noteOffs: [{ channel: 3, note: 69 }] }]);

        expect(onNotesOff).toHaveBeenCalledTimes(1);
        expect(onNotesOff).toHaveBeenCalledWith([{ trackId: 'track-a', noteOffs: [{ channel: 3, note: 69 }] }]);
        expect(panicOutputNotes).toHaveBeenCalledTimes(1);
        expect(nodeA.destroy).toHaveBeenCalledTimes(1);
        expect(nodeB.destroy).not.toHaveBeenCalled();
    });

    it('releases and resets preview capture before replacing the AudioContext runtime', async () => {
        const runtime = await loadRuntime();
        const { yeastPreviewTap } = await import('../yeastPreviewTap');
        const contextA = {} as BaseAudioContext;
        const contextB = {} as BaseAudioContext;
        const nodeA = makeNode(contextA);
        const nodeB = makeNode(contextB);
        const scope = { rackId: 'rack-a', routeId: 'track-a', trackId: 'track-a' };
        const lifecycle: string[] = [];
        createNode.mockResolvedValueOnce(nodeA).mockResolvedValueOnce(nodeB);
        yeastPreviewTap.setEnabled(scope, true);
        nodeA.releasePreview.mockImplementationOnce(() => {
            lifecycle.push('release');
        });
        nodeA.destroy.mockImplementationOnce(() => {
            lifecycle.push('destroy');
        });

        await (runtime as RuntimeWithTransaction).processYeastRuntimeTransaction(makeRuntimeBlockInput(contextA));
        const captureEpoch = yeastPreviewTap.getCaptureState(scope).captureEpoch;
        await runtime.ensureYeastRuntime({ context: contextB, projection: projectionB });

        expect(nodeA.releasePreview).toHaveBeenCalledWith({ ...scope, captureEpoch });
        expect(yeastPreviewTap.read(scope)).toMatchObject({ ...scope, reset: true, events: [], provenance: [] });
        expect(lifecycle).toEqual(['release', 'destroy']);
    });

    it.each(['process', 'projection', 'command', 'panic'] as const)(
        'settles accepted output notes when a %s request times out',
        async (failureKind) => {
            const runtime = await loadRuntime();
            const context = {} as BaseAudioContext;
            const node = makeNode(context);
            const onNotesOff = vi.fn();
            const panicOutputNotes = vi.fn();
            const timeout = new Error(`${failureKind} acknowledgement timed out`);
            const input = makeRuntimeBlockInput(context);
            node.processBlock.mockResolvedValueOnce([
                {
                    timeSamples: 0,
                    trackId: 'track-a',
                    kind: { type: 'noteOn' as const, channel: 1, note: 65, velocity: 100 },
                },
            ]);
            createNode.mockResolvedValueOnce(node);

            await runtime.ensureYeastRuntime({ context, projection: projectionA });
            runtime.setYeastRuntimeNotesOffHandler(onNotesOff);
            runtime.setYeastRuntimeOutputPanicHandler(panicOutputNotes);
            await (runtime as RuntimeWithTransaction).processYeastRuntimeTransaction(input);

            if (failureKind === 'process') {
                node.processBlock.mockRejectedValueOnce(timeout);
                await expect((runtime as RuntimeWithTransaction).processYeastRuntimeTransaction(input)).rejects.toBe(
                    timeout
                );
            } else if (failureKind === 'projection') {
                node.setProjection.mockRejectedValueOnce(timeout);
                await expect(runtime.applyYeastRuntimeProjection(projectionB)).rejects.toBe(timeout);
            } else if (failureKind === 'command') {
                node.sendCommand.mockRejectedValueOnce(timeout);
                await expect(
                    runtime.sendYeastRuntimeCommand({ processorId: 'arp-1', type: 'chordMemory.learn' })
                ).resolves.toEqual({ delivered: false, reason: 'delivery-failed' });
            } else {
                node.allNotesOff.mockRejectedValueOnce(timeout);
                await expect(runtime.sendYeastRuntimeAllNotesOff(512)).resolves.toBeUndefined();
            }

            expect(onNotesOff).toHaveBeenCalledTimes(1);
            expect(onNotesOff).toHaveBeenCalledWith([{ trackId: 'track-a', noteOffs: [{ channel: 1, note: 65 }] }]);
            expect(panicOutputNotes).toHaveBeenCalledTimes(1);
            expect(node.destroy).toHaveBeenCalledTimes(1);
        }
    );

    it('removes host-owned notes after a successful Worker panic so terminal failure cannot release them twice', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const onNotesOff = vi.fn();
        const panicOutputNotes = vi.fn();
        node.processBlock.mockResolvedValueOnce([
            {
                timeSamples: 0,
                trackId: 'track-a',
                kind: { type: 'noteOn' as const, channel: 1, note: 65, velocity: 100 },
            },
            {
                timeSamples: 0,
                trackId: 'track-a',
                kind: { type: 'noteOn' as const, channel: 2, note: 65, velocity: 100 },
            },
        ]);
        createNode.mockResolvedValueOnce(node);

        await runtime.ensureYeastRuntime({ context, projection: projectionA });
        runtime.setYeastRuntimeNotesOffHandler(onNotesOff);
        runtime.setYeastRuntimeOutputPanicHandler(panicOutputNotes);
        await (runtime as RuntimeWithTransaction).processYeastRuntimeTransaction(makeRuntimeBlockInput(context));

        node.emitNotesOff([
            {
                trackId: 'track-a',
                noteOffs: [
                    { channel: 1, note: 65 },
                    { channel: 2, note: 65 },
                ],
            },
        ]);
        node.emitTerminalError(new Error('Worker crashed after panic'));

        expect(onNotesOff).toHaveBeenCalledTimes(1);
        expect(onNotesOff).toHaveBeenCalledWith([
            {
                trackId: 'track-a',
                noteOffs: [
                    { channel: 1, note: 65 },
                    { channel: 2, note: 65 },
                ],
            },
        ]);
        expect(panicOutputNotes).not.toHaveBeenCalled();
    });

    it('fences a terminally failed panic and never settles notes against its replacement', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const nodeA = makeNode(context);
        const nodeB = makeNode(context);
        const pendingAck = deferred<void>();
        const onNotesOff = vi.fn();
        nodeA.allNotesOff.mockReturnValueOnce(pendingAck.promise);
        createNode.mockResolvedValueOnce(nodeA).mockResolvedValueOnce(nodeB);

        await runtime.ensureYeastRuntime({ context, projection: projectionA });
        runtime.setYeastRuntimeNotesOffHandler(onNotesOff);
        const panic = runtime.sendYeastRuntimeAllNotesOff(512);
        await flushRuntimeQueue();
        expect(nodeA.allNotesOff).toHaveBeenCalledWith(512);

        nodeA.emitTerminalError(new Error('Worker crashed during panic'));
        expect(runtime.getYeastRuntimeStatus()).toBe('unavailable');
        await expect(runtime.ensureYeastRuntime({ context, projection: projectionA })).resolves.toBe(nodeB);

        pendingAck.reject(new Error('Worker crashed during panic'));
        await expect(panic).resolves.toBeUndefined();

        expect(onNotesOff).not.toHaveBeenCalled();
        expect(nodeB.allNotesOff).not.toHaveBeenCalled();
        expect(nodeB.destroy).not.toHaveBeenCalled();
        expect(runtime.getYeastRuntimeStatus()).toBe('ready');
    });

    it('discards a panic queued for context A when context B replaces its generation', async () => {
        const runtime = await loadRuntime();
        const contextA = {} as BaseAudioContext;
        const contextB = {} as BaseAudioContext;
        const pendingA = deferred<YeastWorkerResult>();
        const nodeA = makeNode(contextA);
        const nodeB = makeNode(contextB);
        createNode.mockReturnValueOnce(pendingA.promise).mockResolvedValueOnce(nodeB);

        const initializationA = runtime.ensureYeastRuntime({ context: contextA, projection: projectionA });
        void runtime.sendYeastRuntimeAllNotesOff(512);
        const initializationB = runtime.ensureYeastRuntime({ context: contextB, projection: projectionB });

        pendingA.resolve(nodeA);

        await expect(initializationB).resolves.toBe(nodeB);
        await expect(initializationA).resolves.toBeNull();
        expect(nodeA.allNotesOff).not.toHaveBeenCalled();
        expect(nodeB.allNotesOff).not.toHaveBeenCalled();
    });

    it('replays a panic queued during lazy initialization', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const pending = deferred<YeastWorkerResult>();
        const node = makeNode(context);
        createNode.mockReturnValueOnce(pending.promise);

        const initialization = runtime.ensureYeastRuntime({ context, projection: projectionA });
        void runtime.sendYeastRuntimeAllNotesOff(512);
        void runtime.sendYeastRuntimeAllNotesOff(1024);
        pending.resolve(node);

        await expect(initialization).resolves.toBe(node);
        await runtime.ensureYeastRuntime({ context, projection: projectionA });
        expect(node.allNotesOff).toHaveBeenCalledTimes(1);
        expect(node.allNotesOff).toHaveBeenCalledWith(1024);
    });

    it('does not emit unscoped notes when a ready panic cannot be delivered', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const onNotesOff = vi.fn();
        const error = new Error('panic post failed');
        createNode.mockResolvedValueOnce(node);

        await runtime.ensureYeastRuntime({ context, projection: projectionA });
        runtime.setYeastRuntimeNotesOffHandler(onNotesOff);
        node.allNotesOff.mockImplementationOnce(() => {
            throw error;
        });

        await runtime.sendYeastRuntimeAllNotesOff(512);

        expect(onNotesOff).not.toHaveBeenCalled();
        expect(node.destroy).toHaveBeenCalledTimes(1);
        expect(runtime.getYeastRuntimeStatus()).toBe('unavailable');
        expect(runtime.getYeastRuntimeError()).toBe(error.message);
    });

    it('does not emit unscoped notes after an asynchronous panic rejection', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const onNotesOff = vi.fn();
        const error = new Error('panic acknowledgement rejected');
        createNode.mockResolvedValueOnce(node);

        await runtime.ensureYeastRuntime({ context, projection: projectionA });
        runtime.setYeastRuntimeNotesOffHandler(onNotesOff);
        node.allNotesOff.mockRejectedValueOnce(error);

        await expect(runtime.sendYeastRuntimeAllNotesOff(512)).resolves.toBeUndefined();

        expect(onNotesOff).not.toHaveBeenCalled();
        expect(node.destroy).toHaveBeenCalledTimes(1);
        expect(runtime.getYeastRuntimeStatus()).toBe('unavailable');
        expect(runtime.getYeastRuntimeError()).toBe(error.message);
    });

    it('does not release stale panic fallback notes into a replacement runtime', async () => {
        const runtime = await loadRuntime();
        const contextA = {} as BaseAudioContext;
        const contextB = {} as BaseAudioContext;
        const nodeA = makeNode(contextA);
        const nodeB = makeNode(contextB);
        const pendingAck = deferred<void>();
        const onNotesOff = vi.fn();
        createNode.mockResolvedValueOnce(nodeA).mockResolvedValueOnce(nodeB);

        await runtime.ensureYeastRuntime({ context: contextA, projection: projectionA });
        runtime.setYeastRuntimeNotesOffHandler(onNotesOff);
        nodeA.allNotesOff.mockReturnValueOnce(pendingAck.promise);
        const panic = runtime.sendYeastRuntimeAllNotesOff(512);

        const replacement = runtime.ensureYeastRuntime({ context: contextB, projection: projectionB });
        pendingAck.resolve();

        await expect(panic).resolves.toBeUndefined();
        await expect(replacement).resolves.toBe(nodeB);
        expect(onNotesOff).not.toHaveBeenCalled();
    });

    it('does not let a stale panic fallback kill the replacement generation', async () => {
        const runtime = await loadRuntime();
        const contextA = {} as BaseAudioContext;
        const contextB = {} as BaseAudioContext;
        const nodeA = makeNode(contextA);
        const nodeB = makeNode(contextB);
        const pendingAck = deferred<void>();
        const onNotesOff = vi.fn();
        createNode.mockResolvedValueOnce(nodeA).mockResolvedValueOnce(nodeB);

        await runtime.ensureYeastRuntime({ context: contextA, projection: projectionA });
        runtime.setYeastRuntimeNotesOffHandler(onNotesOff);
        const started = deferred<void>();
        nodeA.allNotesOff.mockImplementationOnce(() => {
            started.resolve();
            return pendingAck.promise;
        });
        const panic = runtime.sendYeastRuntimeAllNotesOff(512);
        await started.promise;

        await expect(runtime.ensureYeastRuntime({ context: contextB, projection: projectionB })).resolves.toBe(nodeB);
        nodeB.processBlock.mockResolvedValueOnce([
            {
                timeSamples: 2,
                trackId: 'track-a',
                noteInstanceId: 'successor',
                kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 },
            },
        ]);
        await runtime.processYeastRuntimeTransaction({ ...makeRuntimeBlockInput(contextB), projection: projectionB });
        pendingAck.resolve();
        await expect(panic).resolves.toBeUndefined();

        expect(onNotesOff).not.toHaveBeenCalled();
        expect(nodeB.destroy).not.toHaveBeenCalled();
        runtime.destroyYeastRuntime();
        expect(onNotesOff).toHaveBeenCalledExactlyOnceWith([
            { trackId: 'track-a', noteOffs: [{ channel: 0, note: 60, noteInstanceId: 'successor' }] },
        ]);
    });

    it('settles lazy initialization without replaying an uncertain queued panic', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const pending = deferred<YeastWorkerResult>();
        const node = makeNode(context);
        const replacement = makeNode(context);
        const onNotesOff = vi.fn();
        const error = new Error('queued panic post failed');
        node.allNotesOff.mockImplementationOnce(() => {
            throw error;
        });
        createNode.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(replacement);

        const initialization = runtime.ensureYeastRuntime({ context, projection: projectionA });
        runtime.setYeastRuntimeNotesOffHandler(onNotesOff);
        void runtime.sendYeastRuntimeAllNotesOff(512);
        pending.resolve(node);

        await expect(initialization).resolves.toBeNull();
        expect(onNotesOff).not.toHaveBeenCalled();
        expect(node.destroy).toHaveBeenCalledTimes(1);
        expect(runtime.getYeastRuntimeStatus()).toBe('unavailable');
        expect(runtime.getYeastRuntimeError()).toBe(error.message);

        await expect(runtime.ensureYeastRuntime({ context, projection: projectionA })).resolves.toBe(replacement);
        expect(replacement.allNotesOff).not.toHaveBeenCalled();
    });

    it('keeps panic cleanup when delivery fails without an origin', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const panicError = new Error('panic post failed');
        const onNotesOff = vi.fn();
        createNode.mockResolvedValueOnce(node);

        await runtime.ensureYeastRuntime({ context, projection: projectionA });
        runtime.setYeastRuntimeNotesOffHandler(onNotesOff);
        node.allNotesOff.mockImplementationOnce(() => {
            throw panicError;
        });

        await expect(runtime.sendYeastRuntimeAllNotesOff(512)).resolves.toBeUndefined();
        expect(onNotesOff).not.toHaveBeenCalled();
        expect(node.destroy).toHaveBeenCalledTimes(1);
        expect(runtime.getYeastRuntimeStatus()).toBe('unavailable');
        expect(runtime.getYeastRuntimeError()).toBe(panicError.message);
    });

    it('keeps each projection paired with its block when A and B overlap', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        createNode.mockResolvedValueOnce(node);
        await runtime.ensureYeastRuntime({ context, projection: projectionA });

        const calls: string[] = [];
        const blockA = deferred<MidiEvent[]>();
        node.setProjection.mockImplementation(async (projection: YeastProcessorProjection) => {
            calls.push(`projection:${projection[0]?.id ?? 'empty'}`);
        });
        node.processBlock.mockImplementation(async (events: readonly MidiEvent[]) => {
            const note = events[0]?.kind.type === 'noteOn' ? events[0].kind.note : -1;
            calls.push(`block:${note}`);
            if (note === 60) {
                return blockA.promise;
            }
            return [];
        });

        const processYeastRuntimeTransaction = (runtime as RuntimeWithTransaction).processYeastRuntimeTransaction;
        const inputA: RuntimeBlockInput = {
            context,
            trackId: 'track-a',
            projection: projectionA,
            events: [{ timeSamples: 0, kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 } }],
            blockStartSamples: 0,
            blockEndSamples: 128,
            transport: {
                bpm: 120,
                isPlaying: true,
                sampleRate: 48000,
                ppqPosition: 0,
                barIndex: 0,
                beatInBar: 0,
                timeSigNum: 4,
                timeSigDen: 4,
                loopEnabled: false,
                loopStartPpq: 0,
                loopEndPpq: 0,
            },
        };
        const inputB = {
            ...inputA,
            projection: projectionB,
            events: [{ timeSamples: 0, kind: { type: 'noteOn' as const, channel: 0, note: 61, velocity: 100 } }],
        } satisfies RuntimeBlockInput;

        const processingA = processYeastRuntimeTransaction(inputA);
        await flushRuntimeQueue();
        const processingB = processYeastRuntimeTransaction(inputB);
        await flushRuntimeQueue();

        expect(calls).toEqual(['block:60']);

        blockA.resolve([]);
        await expect(Promise.all([processingA, processingB])).resolves.toEqual([[], []]);
        expect(calls).toEqual(['block:60', 'projection:filter-1', 'block:61']);
    });

    it('reuses unchanged projection revisions and orders a changed projection before its block', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const calls: string[] = [];
        createNode.mockResolvedValueOnce(node);
        node.setProjection.mockImplementation(async (projection: YeastProcessorProjection) => {
            calls.push(`projection:${projection[0]?.id ?? 'empty'}`);
        });
        node.processBlock.mockImplementation(async () => {
            calls.push('block');
            return [];
        });

        await runtime.ensureYeastRuntime({ context, projection: projectionA });
        const processYeastRuntimeTransaction = (runtime as RuntimeWithTransaction).processYeastRuntimeTransaction;
        const input = {
            context,
            trackId: 'track-a',
            projection: projectionA,
            events: [],
            blockStartSamples: 0,
            blockEndSamples: 128,
            transport: {
                bpm: 120,
                isPlaying: true,
                sampleRate: 48000,
                ppqPosition: 0,
                barIndex: 0,
                beatInBar: 0,
                timeSigNum: 4,
                timeSigDen: 4,
                loopEnabled: false,
                loopStartPpq: 0,
                loopEndPpq: 0,
            },
        } satisfies RuntimeBlockInput;

        await processYeastRuntimeTransaction(input);
        await processYeastRuntimeTransaction(input);
        await processYeastRuntimeTransaction({ ...input, projection: projectionB });
        await processYeastRuntimeTransaction({ ...input, projection: projectionB });

        expect(node.setProjection).toHaveBeenCalledTimes(2);
        expect(calls).toEqual(['projection:arp-1', 'block', 'block', 'projection:filter-1', 'block', 'block']);
    });

    it.each(['transaction', 'applyYeastRuntimeProjection'] as const)(
        'releases only residual accepted voices after a topology-changing projection (%s)',
        async (path) => {
            const runtime = await loadRuntime();
            const context = {} as BaseAudioContext;
            const node = makeNode(context);
            const releases = vi.fn();
            const panic = vi.fn();
            createNode.mockResolvedValueOnce(node);
            await runtime.ensureYeastRuntime({ context, projection: projectionA });
            runtime.setYeastRuntimeNotesOffHandler(releases);
            runtime.setYeastRuntimeOutputPanicHandler(panic);

            node.processBlock.mockResolvedValueOnce([
                {
                    timeSamples: 1,
                    trackId: 'track-a',
                    noteInstanceId: 'a',
                    kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 },
                },
                {
                    timeSamples: 2,
                    trackId: 'track-a',
                    noteInstanceId: 'b',
                    kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 },
                },
            ]);
            await runtime.processYeastRuntimeTransaction(makeRuntimeBlockInput(context));
            node.processBlock.mockResolvedValueOnce([
                {
                    timeSamples: 128,
                    trackId: 'track-a',
                    noteInstanceId: 'b',
                    kind: { type: 'noteOff', channel: 0, note: 60 },
                },
            ]);
            await runtime.processYeastRuntimeTransaction(makeRuntimeBlockInput(context));

            node.setProjection.mockImplementationOnce(() => {
                node.emitNotesOff([
                    {
                        trackId: 'track-a',
                        noteOffs: [{ channel: 0, note: 60, noteInstanceId: 'b', sampleFrame: 256 }],
                    },
                ]);
                return Promise.resolve();
            });
            if (path === 'transaction') {
                await runtime.processYeastRuntimeTransaction({
                    ...makeRuntimeBlockInput(context),
                    projection: projectionB,
                });
            } else {
                await runtime.applyYeastRuntimeProjection(projectionB);
            }

            expect(releases).toHaveBeenCalledExactlyOnceWith([
                { trackId: 'track-a', noteOffs: [{ channel: 0, note: 60, noteInstanceId: 'a' }] },
            ]);
            runtime.destroyYeastRuntime();
            expect(releases).toHaveBeenCalledTimes(1);
            expect(panic).not.toHaveBeenCalled();
        }
    );

    it.each(['transaction', 'applyYeastRuntimeProjection'] as const)(
        'keeps accepted voices when a projection only changes parameters (%s)',
        async (path) => {
            const runtime = await loadRuntime();
            const context = {} as BaseAudioContext;
            const node = makeNode(context);
            const releases = vi.fn();
            const panic = vi.fn();
            createNode.mockResolvedValueOnce(node);
            await runtime.ensureYeastRuntime({ context, projection: projectionA });
            runtime.setYeastRuntimeNotesOffHandler(releases);
            runtime.setYeastRuntimeOutputPanicHandler(panic);

            node.processBlock.mockResolvedValueOnce([
                {
                    timeSamples: 1,
                    trackId: 'track-a',
                    noteInstanceId: 'kept',
                    kind: { type: 'noteOn', channel: 0, note: 60, velocity: 100 },
                },
            ]);
            await runtime.processYeastRuntimeTransaction(makeRuntimeBlockInput(context));
            const parameterProjection: YeastProcessorProjection = projectionA.map((processor) => ({
                ...processor,
                params: { ...processor.params, rate_denom: 16 },
            }));
            if (path === 'transaction') {
                await runtime.processYeastRuntimeTransaction({
                    ...makeRuntimeBlockInput(context),
                    projection: parameterProjection,
                });
            } else {
                await runtime.applyYeastRuntimeProjection(parameterProjection);
            }

            expect(node.setProjection).toHaveBeenLastCalledWith(parameterProjection);
            expect(releases).not.toHaveBeenCalled();
            expect(panic).not.toHaveBeenCalled();
            runtime.destroyYeastRuntime();
            expect(releases).toHaveBeenCalledExactlyOnceWith([
                { trackId: 'track-a', noteOffs: [{ channel: 0, note: 60, noteInstanceId: 'kept' }] },
            ]);
            expect(panic).toHaveBeenCalledOnce();
        }
    );

    it('orders dynamic projection, command, and panic behind an in-flight block', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        createNode.mockResolvedValueOnce(node);
        await runtime.ensureYeastRuntime({ context, projection: projectionA });

        const calls: string[] = [];
        const block = deferred<MidiEvent[]>();
        node.setProjection.mockImplementation(async (projection: YeastProcessorProjection) => {
            calls.push(`projection:${projection[0]?.id ?? 'empty'}`);
        });
        node.processBlock.mockImplementation(async () => {
            calls.push('block');
            return block.promise;
        });
        node.sendCommand.mockImplementation(async () => {
            calls.push('command');
            return { accepted: true };
        });
        node.allNotesOff.mockImplementation(async () => {
            calls.push('panic');
        });

        const processYeastRuntimeTransaction = (runtime as RuntimeWithTransaction).processYeastRuntimeTransaction;
        const processing = processYeastRuntimeTransaction({
            context,
            trackId: 'track-a',
            projection: projectionA,
            events: [],
            blockStartSamples: 0,
            blockEndSamples: 128,
            transport: {
                bpm: 120,
                isPlaying: true,
                sampleRate: 48000,
                ppqPosition: 0,
                barIndex: 0,
                beatInBar: 0,
                timeSigNum: 4,
                timeSigDen: 4,
                loopEnabled: false,
                loopStartPpq: 0,
                loopEndPpq: 0,
            },
        });
        await flushRuntimeQueue();

        runtime.setYeastRuntimeProjection(projectionB);
        const command = runtime.sendYeastRuntimeCommand({ processorId: 'cm-1', type: 'chordMemory.learn' });
        const panic = runtime.sendYeastRuntimeAllNotesOff(512);
        await flushRuntimeQueue();
        expect(calls).toEqual(['block']);

        block.resolve([]);
        await expect(processing).resolves.toEqual([]);
        await expect(command).resolves.toEqual({ delivered: true });
        await expect(panic).resolves.toBeUndefined();
        await flushRuntimeQueue();
        expect(calls).toEqual(['block', 'projection:filter-1', 'command', 'panic']);
    });

    it('does not resolve initialization before a queued panic acknowledgement', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const pending = deferred<YeastWorkerResult>();
        const node = makeNode(context);
        const pendingAck = deferred<void>();
        node.allNotesOff.mockReturnValueOnce(pendingAck.promise);
        createNode.mockReturnValueOnce(pending.promise);

        const initialization = runtime.ensureYeastRuntime({ context, projection: projectionA });
        void runtime.sendYeastRuntimeAllNotesOff(512);
        pending.resolve(node);

        let settled = false;
        void initialization.then(
            () => {
                settled = true;
                return true;
            },
            () => {
                settled = true;
                return true;
            }
        );
        await Promise.resolve();
        await Promise.resolve();

        expect(node.allNotesOff).toHaveBeenCalledWith(512);
        expect(settled).toBe(false);

        pendingAck.resolve();
        await expect(initialization).resolves.toBe(node);
    });

    it('retains one same-generation panic for an initialization retry after failure', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        createNode.mockRejectedValueOnce(new Error('worker unavailable')).mockResolvedValueOnce(node);

        const failedInitialization = runtime.ensureYeastRuntime({ context, projection: projectionA });
        void runtime.sendYeastRuntimeAllNotesOff(512);

        await expect(failedInitialization).resolves.toBeNull();
        await expect(runtime.ensureYeastRuntime({ context, projection: projectionA })).resolves.toBe(node);

        expect(node.allNotesOff).toHaveBeenCalledTimes(1);
        expect(node.allNotesOff).toHaveBeenCalledWith(512);
    });

    it('returns a truthful unavailable result instead of queueing a command during initialization', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const pending = deferred<YeastWorkerResult>();
        const node = makeNode(context);
        const command: YeastProcessorCommand = { processorId: 'cm-1', type: 'chordMemory.learn' };
        createNode.mockReturnValueOnce(pending.promise);

        const initialization = runtime.ensureYeastRuntime({ context, projection: projectionA });

        await expect(runtime.sendYeastRuntimeCommand(command)).resolves.toEqual({
            delivered: false,
            reason: 'runtime-unavailable',
        });
        pending.resolve(node);

        await initialization;
        expect(node.sendCommand).not.toHaveBeenCalled();
    });

    it('converts a command acknowledgement rejection to delivery-failed without an unhandled rejection', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const command: YeastProcessorCommand = { processorId: 'cm-1', type: 'chordMemory.clear' };
        createNode.mockResolvedValueOnce(node);

        await runtime.ensureYeastRuntime({ context, projection: projectionA });
        node.sendCommand.mockRejectedValueOnce(new Error('acknowledgement timed out'));

        const delivery = runtime.sendYeastRuntimeCommand(command);

        await expect(delivery).resolves.toEqual({
            delivered: false,
            reason: 'delivery-failed',
        });
        expect(node.destroy).toHaveBeenCalledTimes(1);
    });

    it('does not replay a delivered command on projection replay or context replacement', async () => {
        const runtime = await loadRuntime();
        const contextA = {} as BaseAudioContext;
        const contextB = {} as BaseAudioContext;
        const nodeA = makeNode(contextA);
        const nodeB = makeNode(contextB);
        const command: YeastProcessorCommand = { processorId: 'cm-1', type: 'chordMemory.clear' };
        createNode.mockResolvedValueOnce(nodeA).mockResolvedValueOnce(nodeB);

        await runtime.ensureYeastRuntime({ context: contextA, projection: projectionA });
        await expect(runtime.sendYeastRuntimeCommand(command)).resolves.toEqual({ delivered: true });
        runtime.setYeastRuntimeProjection(projectionB);
        await runtime.ensureYeastRuntime({ context: contextB, projection: projectionB });

        expect(nodeA.sendCommand).toHaveBeenCalledTimes(1);
        expect(nodeA.sendCommand).toHaveBeenCalledWith(command);
        expect(nodeB.sendCommand).not.toHaveBeenCalled();
    });

    it('returns delivery-failed when the current node rejects a command acknowledgement', async () => {
        const runtime = await loadRuntime();
        const context = {} as BaseAudioContext;
        const node = makeNode(context);
        const command: YeastProcessorCommand = { processorId: 'cm-1', type: 'chordMemory.clear' };
        createNode.mockResolvedValueOnce(node);
        await runtime.ensureYeastRuntime({ context, projection: projectionA });
        node.sendCommand.mockResolvedValueOnce({ accepted: false, error: 'not accepted' });

        await expect(runtime.sendYeastRuntimeCommand(command)).resolves.toEqual({
            delivered: false,
            reason: 'delivery-failed',
        });
    });

    it('returns delivery-failed when the runtime generation changes before acknowledgement', async () => {
        const runtime = await loadRuntime();
        const contextA = {} as BaseAudioContext;
        const contextB = {} as BaseAudioContext;
        const nodeA = makeNode(contextA);
        const nodeB = makeNode(contextB);
        const pendingAck = deferred<{ accepted: boolean }>();
        const command: YeastProcessorCommand = { processorId: 'cm-1', type: 'chordMemory.learn' };
        createNode.mockResolvedValueOnce(nodeA).mockResolvedValueOnce(nodeB);

        await runtime.ensureYeastRuntime({ context: contextA, projection: projectionA });
        nodeA.sendCommand.mockReturnValueOnce(pendingAck.promise);
        const delivery = runtime.sendYeastRuntimeCommand(command);
        await flushRuntimeQueue();

        await runtime.ensureYeastRuntime({ context: contextB, projection: projectionB });
        pendingAck.resolve({ accepted: true });

        await expect(delivery).resolves.toEqual({
            delivered: false,
            reason: 'delivery-failed',
        });
        expect(nodeA.sendCommand).toHaveBeenCalledTimes(1);
        expect(nodeB.sendCommand).not.toHaveBeenCalled();
    });

    it('does not return late processed events from an old generation', async () => {
        const runtime = await loadRuntime();
        const contextA = {} as BaseAudioContext;
        const contextB = {} as BaseAudioContext;
        const nodeA = makeNode(contextA);
        const nodeB = makeNode(contextB);
        const lateResult = deferred<MidiEvent[]>();
        createNode.mockResolvedValueOnce(nodeA).mockResolvedValueOnce(nodeB);

        await runtime.ensureYeastRuntime({ context: contextA, projection: projectionA });
        nodeA.processBlock.mockReturnValueOnce(lateResult.promise);

        const processing = runtime.processYeastRuntimeBlock({
            context: contextA,
            trackId: 'track-a',
            events: [],
            blockStartSamples: 0,
            blockEndSamples: 128,
            transport: {
                isPlaying: true,
                bpm: 120,
                sampleRate: 48000,
                ppqPosition: 0,
                barIndex: 0,
                beatInBar: 0,
                timeSigNum: 4,
                timeSigDen: 4,
                loopEnabled: false,
                loopStartPpq: 0,
                loopEndPpq: 0,
            },
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(nodeA.processBlock).toHaveBeenCalledTimes(1);

        await expect(runtime.ensureYeastRuntime({ context: contextB, projection: projectionB })).resolves.toBe(nodeB);
        lateResult.resolve([]);

        await expect(processing).rejects.toThrow(/runtime changed/);
        expect(nodeB.processBlock).not.toHaveBeenCalled();
    });

    it('does not initialize a stale queued transaction after context replacement', async () => {
        const runtime = await loadRuntime();
        const contextA = {} as BaseAudioContext;
        const contextB = {} as BaseAudioContext;
        const nodeB = makeNode(contextB);
        createNode.mockResolvedValueOnce(nodeB);

        const processYeastRuntimeTransaction = (runtime as RuntimeWithTransaction).processYeastRuntimeTransaction;
        const staleProcessing = processYeastRuntimeTransaction({
            context: contextA,
            trackId: 'track-a',
            projection: projectionA,
            events: [],
            blockStartSamples: 0,
            blockEndSamples: 128,
            transport: {
                bpm: 120,
                isPlaying: true,
                sampleRate: 48000,
                ppqPosition: 0,
                barIndex: 0,
                beatInBar: 0,
                timeSigNum: 4,
                timeSigDen: 4,
                loopEnabled: false,
                loopStartPpq: 0,
                loopEndPpq: 0,
            },
        });

        const replacement = runtime.ensureYeastRuntime({ context: contextB, projection: projectionB });

        await expect(replacement).resolves.toBe(nodeB);
        await expect(staleProcessing).resolves.toBeNull();
        expect(nodeB.processBlock).not.toHaveBeenCalled();
    });

    describe('processYeastRuntimeBlock (standalone ready-runtime fast path)', () => {
        it('returns null when no runtime is ready', async () => {
            const runtime = (await loadRuntime()) as RuntimeWithStandaloneBlock;
            const context = {} as BaseAudioContext;

            const output = await runtime.processYeastRuntimeBlock({
                context,
                trackId: 'track-a',
                events: [],
                blockStartSamples: 0,
                blockEndSamples: 128,
                transport: makeRuntimeBlockInput(context).transport,
            });

            expect(output).toBeNull();
        });

        it('returns null when the node context does not match the request', async () => {
            const runtime = (await loadRuntime()) as RuntimeWithStandaloneBlock;
            const contextA = {} as BaseAudioContext;
            const contextB = {} as BaseAudioContext;
            const node = makeNode(contextA);
            createNode.mockResolvedValueOnce(node);

            await runtime.ensureYeastRuntime({ context: contextA, projection: projectionA });

            const output = await runtime.processYeastRuntimeBlock({
                context: contextB,
                trackId: 'track-a',
                events: [],
                blockStartSamples: 0,
                blockEndSamples: 128,
                transport: makeRuntimeBlockInput(contextA).transport,
            });

            expect(output).toBeNull();
            expect(node.processBlock).not.toHaveBeenCalled();
        });

        it('processes a block against the ready runtime without re-applying the projection', async () => {
            const runtime = (await loadRuntime()) as RuntimeWithStandaloneBlock;
            const context = {} as BaseAudioContext;
            const node = makeNode(context);
            const events: MidiEvent[] = [
                { timeSamples: 0, trackId: 'track-a', kind: { type: 'noteOn', channel: 0, note: 60, velocity: 90 } },
            ];
            node.processBlock.mockResolvedValueOnce(events);
            createNode.mockResolvedValueOnce(node);

            await runtime.ensureYeastRuntime({ context, projection: projectionA });
            node.setProjection.mockClear();

            const output = await runtime.processYeastRuntimeBlock({
                context,
                rackId: 'rack-a',
                routeId: 'track-a',
                trackId: 'track-a',
                events,
                blockStartSamples: 0,
                blockEndSamples: 128,
                transport: makeRuntimeBlockInput(context).transport,
            });

            // Standalone block never re-applies the projection; that is the
            // transaction path's responsibility.
            expect(node.setProjection).not.toHaveBeenCalled();
            expect(output).toBe(events);
            expect(node.processBlock).toHaveBeenCalledTimes(1);
        });

        it('remembers a preview binding when capture is enabled for the block scope', async () => {
            const runtime = (await loadRuntime()) as RuntimeWithStandaloneBlock;
            const { yeastPreviewTap } = await import('../yeastPreviewTap');
            const previewScope = { rackId: 'rack-a', routeId: 'track-a', trackId: 'track-a' };
            yeastPreviewTap.setEnabled(previewScope, false);
            yeastPreviewTap.setEnabled(previewScope, true);
            const context = {} as BaseAudioContext;
            const node = makeNode(context);
            const expectedEpoch = yeastPreviewTap.getCaptureState(previewScope).captureEpoch;
            node.processBlock.mockResolvedValueOnce([]);
            createNode.mockResolvedValueOnce(node);

            await runtime.ensureYeastRuntime({ context, projection: projectionA });

            await runtime.processYeastRuntimeBlock({
                context,
                rackId: 'rack-a',
                routeId: 'track-a',
                trackId: 'track-a',
                events: [],
                blockStartSamples: 0,
                blockEndSamples: 128,
                transport: makeRuntimeBlockInput(context).transport,
            });

            expect(node.processBlock).toHaveBeenCalledWith(
                [],
                0,
                128,
                expect.any(Object),
                'track-a',
                true,
                'rack-a',
                'track-a',
                expectedEpoch,
                undefined
            );
            yeastPreviewTap.setEnabled(previewScope, false);
        });

        it('fails the runtime when processBlock rejects on the standalone path', async () => {
            const runtime = (await loadRuntime()) as RuntimeWithStandaloneBlock;
            const context = {} as BaseAudioContext;
            const node = makeNode(context);
            node.processBlock.mockRejectedValueOnce(new Error('boom'));
            createNode.mockResolvedValueOnce(node);

            await runtime.ensureYeastRuntime({ context, projection: projectionA });
            expect(runtime.getYeastRuntimeStatus()).toBe('ready');

            await expect(
                runtime.processYeastRuntimeBlock({
                    context,
                    trackId: 'track-a',
                    events: [],
                    blockStartSamples: 0,
                    blockEndSamples: 128,
                    transport: makeRuntimeBlockInput(context).transport,
                })
            ).rejects.toThrow('boom');

            // A processing failure invalidates the runtime and surfaces the error.
            expect(runtime.getYeastRuntimeStatus()).toBe('unavailable');
            expect(runtime.getYeastRuntimeError()).toBe('boom');
            expect(node.destroy).toHaveBeenCalled();
        });
    });
});
