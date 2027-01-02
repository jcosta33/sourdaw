import { describe, it, expect, vi, beforeEach } from 'vitest';

import { getGainEnvelopeSeries, gainEnvelopeStore } from '#/modules/Arrangement/stores';
import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import {
    createBufferSource,
    ensureTrackStrip,
    getAudioContext,
    getCompensationDelay,
    getCachedAudioBuffer,
    getCurrentTime,
} from '#/modules/AudioEngine/useCases';
import { sidechainStore } from '#/modules/Routing/stores';
import {
    MICRO_FADE_SECONDS,
    clampClipFadeInDurationSeconds,
    clampClipFadeOutStartSeconds,
} from '#/utils/clipFadeScheduleClamp';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { boundStretchRatio } from '#/utils/stretchRatioBound';

import { defaultTransportState } from '../../../models/TransportState';
import { schedulerSession, stopActiveSources } from '../../playheadScheduler/schedulerSession';
import { gainNodePool } from '../audioClipSchedulingState';
import { disposeAudioClipScheduling } from '../disposeAudioClipScheduling';
import { scheduleAudioClips } from '../scheduleAudioClips';
import { type ResolvedAudioPart, type ScheduledPartSource, scheduledAudioPartKeys } from '../scheduledAudioPartKeys';
import { scheduleFrozenTrack } from '../scheduleFrozenTrack';

// trackStore holds a single active audio track; resolveClipsWithComping supplies
// the clip(s) under test so the clip shape is controlled directly by each test.
const trackStoreState: { value: { tracks: unknown[] } } = { value: { tracks: [] } };
vi.mock('#/modules/Arrangement/stores', () => ({
    gainEnvelopeStore: { value: null },
    trackStore: {
        get value() {
            return trackStoreState.value;
        },
    },
    getGainEnvelopeSeries: vi.fn(() => undefined),
}));
const { tempoMapStore } = vi.hoisted((): { tempoMapStore: { value: { changes: unknown[] } | null } } => ({
    tempoMapStore: { value: { changes: [] } },
}));
vi.mock('../../../stores/tempoMapStore', () => ({ tempoMapStore }));
vi.mock('#/modules/AudioEngine/useCases', () => ({
    ensureTrackStrip: vi.fn(() => ({ gainNode: { connect: vi.fn() } })),
    getCurrentTime: vi.fn(() => 0),
    createBufferSource: vi.fn(),
    getCachedAudioBuffer: vi.fn(),
    getAudioContext: vi.fn(() => ({
        currentTime: 0,
        createGain: vi.fn(() => ({
            gain: {
                value: 1,
                cancelScheduledValues: vi.fn(),
                setValueAtTime: vi.fn(),
                linearRampToValueAtTime: vi.fn(),
                exponentialRampToValueAtTime: vi.fn(),
            },
            connect: vi.fn(),
            disconnect: vi.fn(),
        })),
    })),
    getCompensationDelay: vi.fn(() => 0),
}));
// `projectClipLoopExpansion` is deliberately not stubbed: it is a pure leaf,
// and these assertions are meant to run against the real loop projection.
vi.mock('#/modules/Arrangement/useCases', () => ({
    resolveClipsWithComping: vi.fn(() => []),
    collaborationAssetTransfer: {
        read: () => ({
            isSessionActive: () => collaborationAssetState.sessionActive,
            current: () => collaborationAssetState.transfer,
        }),
    },
}));
vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));
vi.mock('../scheduleFrozenTrack', () => ({
    scheduleFrozenTrack: vi.fn(() => false),
}));
const collaborationAssetState: {
    sessionActive: boolean;
    transfer: { requestAsset: (hash: string) => void } | null;
} = { sessionActive: false, transfer: null };
// `TempoMap` is deliberately NOT stubbed: it is a pure leaf, and the timing
// these tests pin is exactly the question of which conversion the scheduler
// asks it for. With an empty map every query falls back to
// `defaultTransportState.tempo` (120), so the timeline runs at 2 beats/s.

const mockResolveClips = vi.mocked(resolveClipsWithComping);
const mockCreateBufferSource = vi.mocked(createBufferSource);
const mockGetCachedAudioBuffer = vi.mocked(getCachedAudioBuffer);

function makeAudioTrack(clips: unknown[]): unknown {
    return {
        id: 'track-1',
        kind: 'audio',
        muted: false,
        clips,
        freezeState: { status: 'active', frozenBufferId: null },
    };
}

function makeAudioClip(overrides: Record<string, unknown> = {}): unknown {
    return {
        id: 'clip-1',
        name: 'Clip 1',
        type: 'audio',
        muted: false,
        audioBufferId: 'buf-1',
        regionStartBeat: 0,
        regionEndBeat: 4,
        startBeat: 8,
        endBeat: 12,
        stretchMode: 'off',
        stretchRatio: 1,
        loopEnabled: false,
        loopLength: undefined,
        audioOffsetBeats: 0,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        ...overrides,
    };
}

function makeRollingClip(): ReturnType<typeof resolveClipsWithComping>[number] {
    return {
        id: 'clip-1',
        trackId: 'track-1',
        name: 'Clip 1',
        type: 'audio',
        muted: false,
        audioBufferId: 'buf-1',
        regionStartBeat: 0,
        regionEndBeat: 4,
        sourceStartBeat: 0,
        startBeat: 4,
        endBeat: 8,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#fff',
        locked: false,
        stretchMode: 'off',
        stretchRatio: 1,
        loopEnabled: false,
        audioOffsetBeats: 0,
    };
}

type StartFn = (when: number, offset: number, duration: number) => void;

/**
 * A fresh fake AudioBufferSourceNode that records its start() arguments.
 *
 * `start` rejects a negative `when`, `offset`, or `duration` because the real
 * node does: the Web Audio specification requires
 * `AudioBufferSourceNode.start(when, offset, duration)` to throw a
 * `RangeError` when any of the three is negative — `when` has no meaning
 * before the context's origin, `offset` has no earlier sample to seek to, and
 * `duration` has no negative span of audio to play. A fake that only checked
 * `offset` would stay green on a scheduler that computes a negative
 * `playDuration` and hands it straight to `start()` — exactly the defect the
 * `playDuration <= 0` guard in the scheduler exists to prevent.
 */
function makeFakeSource(): {
    start: ReturnType<typeof vi.fn<StartFn>>;
    onended: (() => void) | null;
    [k: string]: unknown;
} {
    return {
        buffer: null,
        playbackRate: { value: 1 },
        connect: vi.fn(),
        disconnect: vi.fn(),
        start: vi.fn<StartFn>((when, offset, duration) => {
            if (when < 0 || offset < 0 || duration < 0) {
                throw new RangeError('start() arguments must be non-negative');
            }
        }),
        onended: null,
    };
}

type GainWrite = { kind: 'set' | 'linear' | 'exponential'; value: number; time: number };

function gainLedger() {
    const nodes: ReturnType<typeof createGain>[] = [];
    let seedFailure = false;
    function createGain() {
        let intrinsic = 1;
        const timeline: GainWrite[] = [];
        const operations: string[] = [];
        return {
            timeline,
            operations,
            connect: vi.fn(),
            disconnect: vi.fn(),
            gain: {
                get value() {
                    return intrinsic;
                },
                set value(value: number) {
                    if (seedFailure) {
                        throw new Error('seed rejected');
                    }
                    operations.push('intrinsic');
                    intrinsic = value;
                },
                cancelScheduledValues: vi.fn((time: number) => {
                    operations.push(`cancel:${time}`);
                    for (let index = timeline.length - 1; index >= 0; index--) {
                        if (timeline[index]!.time >= time) {
                            timeline.splice(index, 1);
                        }
                    }
                }),
                setValueAtTime: vi.fn((value: number, time: number) => timeline.push({ kind: 'set', value, time })),
                linearRampToValueAtTime: vi.fn((value: number, time: number) =>
                    timeline.push({ kind: 'linear', value, time })
                ),
                exponentialRampToValueAtTime: vi.fn((value: number, time: number) =>
                    timeline.push({ kind: 'exponential', value, time })
                ),
            },
        };
    }
    const context = {
        currentTime: 0,
        createGain: vi.fn(() => {
            const node = createGain();
            nodes.push(node);
            return node;
        }),
    };
    return {
        nodes,
        context,
        rejectSeed: () => {
            seedFailure = true;
        },
    };
}

function withGainLedger(run: (ledger: ReturnType<typeof gainLedger>) => void): void {
    const port = vi.mocked(getAudioContext);
    const original = port.getMockImplementation();
    if (!original) {
        throw new Error('Expected the browser hardware boundary');
    }
    const ledger = gainLedger();
    port.mockImplementation(() => ledger.context as unknown as ReturnType<typeof getAudioContext>);
    try {
        run(ledger);
    } finally {
        port.mockImplementation(original);
    }
}

describe('scheduleAudioClips', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        trackStoreState.value = { tracks: [] };
        sidechainStore.set({ routes: [] });
        collaborationAssetState.sessionActive = false;
        tempoMapStore.value = { changes: [] };
        // Reset implementations that other tests override via mockReturnValue —
        // clearAllMocks only clears call records, not per-test return values.
        vi.mocked(getCurrentTime).mockReturnValue(0);
        vi.mocked(getCompensationDelay).mockReturnValue(0);
        vi.mocked(getGainEnvelopeSeries).mockReturnValue(undefined);
        (gainEnvelopeStore as { value: unknown }).value = null;
        collaborationAssetState.transfer = null;
        mockResolveClips.mockReturnValue([]);
        // The seam records are scheduler-session singletons: a case that leaves
        // either standing would floor the next case's emissions as handovers.
        schedulerSession.pendingSeam = null;
        schedulerSession.lastLoopSeamAudioTime = null;
        disposeAudioClipScheduling();
    });

    it('places a future rolling clip on the tick frame after the render clock advances', () => {
        const source = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(source as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([makeRollingClip()]);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };
        const tick = 480000 / 48000;
        vi.mocked(getCurrentTime).mockReturnValue((480000 + 256) / 48000);
        scheduleAudioClips(3.9, 4.1, 3.8, new Set(), new Set(), [], defaultTransportState, undefined, {
            rollingSchedulingAnchor: tick,
        });
        expect(Math.round(source.start.mock.calls[0]![0] * 48000)).toBe(484800);
    });

    it('clamps a rolling source to the latest clock after its mapped start has passed', () => {
        const source = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(source as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([makeRollingClip()]);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };
        const sampleRate = 48000;
        const tickFrame = 480000;
        const latestFrame = 489600;
        vi.mocked(getCurrentTime).mockReturnValue(latestFrame / sampleRate);
        scheduleAudioClips(3.9, 4.1, 3.8, new Set(), new Set(), [], defaultTransportState, undefined, {
            rollingSchedulingAnchor: tickFrame / sampleRate,
        });
        expect(Math.round(source.start.mock.calls[0]![0] * sampleRate)).toBe(latestFrame);
        expect(Math.round(source.start.mock.calls[0]![1] * sampleRate)).toBe(4800);
    });

    it('emits only the selected track during a media handoff', () => {
        const source = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(source as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        const target = { ...makeRollingClip(), id: 'target-clip', trackId: 'target' };
        const peer = { ...makeRollingClip(), id: 'peer-clip', trackId: 'peer' };
        mockResolveClips.mockImplementation((trackId) => (trackId === 'target' ? [target] : [peer]));
        trackStoreState.value = {
            tracks: ['peer', 'target'].map((id) => ({
                id,
                kind: 'audio',
                muted: false,
                clips: [],
                freezeState: { status: 'active', frozenBufferId: null },
            })),
        };
        const scheduled = new Set<string>();
        scheduleAudioClips(3.9, 4.1, 3.8, scheduled, new Set(), [], defaultTransportState, undefined, {
            onlyTrackId: 'target',
        });
        expect(source.start).toHaveBeenCalledTimes(1);
        expect([...scheduled]).toEqual([expect.stringMatching(/^target-clip:0:4:buf-1:b0:/)]);
    });

    it('retains omitted track dedup keys across an onlyTrackId media handoff after onended', () => {
        const peerSource = makeFakeSource();
        const targetSource = makeFakeSource();
        mockCreateBufferSource
            .mockReturnValueOnce(peerSource as unknown as AudioBufferSourceNode)
            .mockReturnValueOnce(targetSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        const target = { ...makeRollingClip(), id: 'target-clip', trackId: 'target' };
        const peer = { ...makeRollingClip(), id: 'peer-clip', trackId: 'peer' };
        mockResolveClips.mockImplementation((trackId) => (trackId === 'target' ? [target] : [peer]));
        trackStoreState.value = {
            tracks: ['peer', 'target'].map((id) => ({
                id,
                kind: 'audio',
                muted: false,
                clips: [],
                freezeState: { status: 'active', frozenBufferId: null },
            })),
        };
        const scheduled = new Set<string>();
        const active: AudioBufferSourceNode[] = [];

        scheduleAudioClips(3.9, 4.1, 3.8, scheduled, new Set(), active, defaultTransportState, undefined, {
            onlyTrackId: 'peer',
        });
        expect(peerSource.start).toHaveBeenCalledTimes(1);
        peerSource.onended?.();
        expect(active).toEqual([]);

        scheduleAudioClips(3.9, 4.1, 3.8, scheduled, new Set(), active, defaultTransportState, undefined, {
            onlyTrackId: 'target',
        });
        expect(targetSource.start).toHaveBeenCalledTimes(1);
        expect([...scheduled]).toEqual([
            expect.stringMatching(/^peer-clip:0:4:buf-1:b0:/),
            expect.stringMatching(/^target-clip:0:4:buf-1:b0:/),
        ]);

        scheduleAudioClips(4.1, 4.3, 4.0, scheduled, new Set(), active, defaultTransportState);
        expect(mockCreateBufferSource).toHaveBeenCalledTimes(2);
    });

    it('does not notify when there are no tracks', () => {
        trackStoreState.value = { tracks: [] };
        scheduleAudioClips(0, 4, 0, new Set(), new Set(), [], defaultTransportState);

        expect(notifyUser).not.toHaveBeenCalled();
    });

    describe.each([false, true])('fade acquisition with actual pool reuse=%s', (reuse) => {
        it.each([
            { label: 'micro attack', clip: { gain: 0.25 }, position: 0, clock: 0, from: 0, seed: 0 },
            {
                label: 'remaining drawn attack',
                clip: { gain: 0.25, fadeInBeats: 2 },
                position: 9,
                clock: 4.5,
                from: 0,
                seed: 0.125,
            },
            {
                label: 'elapsed drawn attack',
                clip: { gain: 0.25, fadeInBeats: 2 },
                position: 11,
                clock: 5.5,
                from: 0,
                seed: 0.25,
            },
            {
                label: 'preroll after drawn attack',
                clip: { gain: 0.25, fadeInBeats: 0.1, audioOffsetBeats: -2 },
                position: 11,
                clock: 5.5,
                from: 0,
                seed: 0,
            },
            {
                label: 'nonfirst loop iteration',
                clip: { gain: 0.25, loopEnabled: true, loopLength: 2 },
                position: 0,
                clock: 0,
                from: 10,
                seed: 0.25,
            },
            {
                label: 'two millisecond same-time plateau',
                clip: { gain: 0.25, endBeat: 8.004 },
                position: 0,
                clock: 0,
                from: 0,
                seed: 0.25,
            },
            {
                label: 'late final two millisecond join',
                clip: { gain: 0.25 },
                position: 11.996,
                clock: 5.998,
                from: 0,
                seed: 0.25,
            },
        ])('seeds $label before the first native start', ({ clip, position, clock, from, seed }) => {
            withGainLedger((ledger) => {
                mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
                trackStoreState.value = { tracks: [makeAudioTrack([])] };
                if (reuse) {
                    const warm = makeFakeSource();
                    mockCreateBufferSource.mockReturnValue(warm as unknown as AudioBufferSourceNode);
                    mockResolveClips.mockReturnValue([
                        makeAudioClip({ gain: 0.8, startBeat: 0, endBeat: 0.5 }),
                    ] as ReturnType<typeof resolveClipsWithComping>);
                    scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);
                    const end = warm.onended;
                    expect(typeof end).toBe('function');
                    ledger.context.currentTime = 1;
                    (end as () => void)();
                    expect(gainNodePool[0]).toBe(ledger.nodes[0]);
                    // This is an actual released private node, with an old unity
                    // event surviving before the next acquisition's clock.
                    ledger.nodes[0]!.gain.setValueAtTime(1, 0.5);
                }
                vi.mocked(getCurrentTime).mockReturnValue(100 + clock);
                ledger.context.currentTime = 100 + clock;
                const source = makeFakeSource();
                const starts: { intrinsic: number; timeline: GainWrite[]; node: unknown }[] = [];
                source.start.mockImplementation(() => {
                    const node = ledger.nodes[0]!;
                    starts.push({ intrinsic: node.gain.value, timeline: [...node.timeline], node });
                });
                mockCreateBufferSource.mockReturnValue(source as unknown as AudioBufferSourceNode);
                mockResolveClips.mockReturnValue([makeAudioClip(clip)] as ReturnType<typeof resolveClipsWithComping>);
                scheduleAudioClips(from, 12, position, new Set(), new Set(), [], defaultTransportState);
                expect(starts).toHaveLength(1);
                expect(starts[0]!.intrinsic).toBeCloseTo(seed, 12);
                expect(starts[0]!.timeline).toEqual([]);
                expect(starts[0]!.node).toBe(ledger.nodes[0]);
                expect(ledger.context.createGain).toHaveBeenCalledTimes(1);
            });
        });
    });

    it.each([{ series: undefined }, { series: [] }])(
        'keeps an absent or empty envelope at unity ($series)',
        ({ series }) => {
            withGainLedger((ledger) => {
                vi.mocked(getGainEnvelopeSeries).mockReturnValue(series);
                mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
                mockResolveClips.mockReturnValue([makeAudioClip()] as ReturnType<typeof resolveClipsWithComping>);
                trackStoreState.value = { tracks: [makeAudioTrack([])] };
                const source = makeFakeSource();
                const snapshots: number[][] = [];
                source.start.mockImplementation(() => snapshots.push(ledger.nodes.map((node) => node.gain.value)));
                mockCreateBufferSource.mockReturnValue(source as unknown as AudioBufferSourceNode);
                scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);
                expect(snapshots).toEqual(series ? [[0, 1]] : [[0]]);
                expect(getCurrentTime).toHaveBeenCalledTimes(2);
                if (series) {
                    expect(ledger.nodes[1]!.operations).toEqual([]);
                    expect(ledger.nodes[1]!.timeline).toEqual([]);
                }
            });
        }
    );

    it('initializes a fade acquired from the final released envelope node', () => {
        withGainLedger((ledger) => {
            const warm = makeFakeSource();
            mockCreateBufferSource.mockReturnValue(warm as unknown as AudioBufferSourceNode);
            mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
            mockResolveClips.mockReturnValue([makeAudioClip({ startBeat: 0, endBeat: 0.5 })] as ReturnType<
                typeof resolveClipsWithComping
            >);
            trackStoreState.value = { tracks: [makeAudioTrack([])] };
            vi.mocked(getGainEnvelopeSeries).mockReturnValue([
                { beatOffset: 0, gainDb: -6 },
                { beatOffset: 0.5, gainDb: 0 },
            ]);
            scheduleAudioClips(0, 1, 0, new Set(), new Set(), [], defaultTransportState);
            const oldEnvelope = ledger.nodes[1]!;
            expect(oldEnvelope.timeline[0]?.value).toBeCloseTo(0.5011872336272722, 12);
            const end = warm.onended;
            expect(typeof end).toBe('function');
            ledger.context.currentTime = 1;
            (end as () => void)();
            expect(gainNodePool.at(-1)).toBe(oldEnvelope);
            const source = makeFakeSource();
            source.start.mockImplementation(() => {
                expect(source.fadeGainNode).toBe(oldEnvelope);
                expect(oldEnvelope.gain.value).toBe(0);
                expect(oldEnvelope.timeline).toEqual([]);
            });
            vi.mocked(getCurrentTime).mockReturnValue(10);
            ledger.context.currentTime = 10;
            vi.mocked(getGainEnvelopeSeries).mockReturnValue(undefined);
            mockCreateBufferSource.mockReturnValue(source as unknown as AudioBufferSourceNode);
            scheduleAudioClips(0, 1, 0, new Set(), new Set(), [], defaultTransportState);
            expect(source.start).toHaveBeenCalledOnce();
            expect(ledger.context.createGain).toHaveBeenCalledTimes(2);
        });
    });

    it.each(['exhausted', 'seed rejected', 'source rejected'] as const)(
        'releases unstarted gains after %s',
        (failure) => {
            withGainLedger((ledger) => {
                vi.mocked(getGainEnvelopeSeries).mockReturnValue([]);
                mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
                mockResolveClips.mockReturnValue([
                    makeAudioClip({ audioOffsetSeconds: failure === 'exhausted' ? 200 : 0 }),
                ] as ReturnType<typeof resolveClipsWithComping>);
                trackStoreState.value = { tracks: [makeAudioTrack([])] };
                const source = makeFakeSource();
                if (failure === 'seed rejected') {
                    ledger.rejectSeed();
                }
                if (failure === 'source rejected') {
                    source.start.mockImplementation(() => {
                        throw new Error('source rejected');
                    });
                }
                mockCreateBufferSource.mockReturnValue(source as unknown as AudioBufferSourceNode);
                const active: AudioBufferSourceNode[] = [];
                const emit = () => scheduleAudioClips(0, 16, 0, new Set(), new Set(), active, defaultTransportState);
                if (failure === 'exhausted') {
                    expect(emit).not.toThrow();
                } else {
                    expect(emit).toThrow(failure);
                }
                expect(active).toEqual([]);
                expect(gainNodePool).toHaveLength(2);
                expect(ledger.nodes.every((node) => node.disconnect.mock.calls.length === 1)).toBe(true);
                if (failure !== 'source rejected') {
                    expect(source.start).not.toHaveBeenCalled();
                }
            });
        }
    );

    it.each([false, true])('retains shared-pass gain custody through a later native failure=%s', (failSecond) => {
        withGainLedger((ledger) => {
            mockGetCachedAudioBuffer.mockReturnValue({ duration: 4 } as AudioBuffer);
            mockResolveClips.mockReturnValue([
                makeAudioClip({
                    startBeat: 6,
                    endBeat: 10,
                    loopEnabled: true,
                    loopLength: 4,
                    loopOriginBeat: 1,
                    audioOffsetBeats: 5,
                }),
            ] as ReturnType<typeof resolveClipsWithComping>);
            trackStoreState.value = { tracks: [makeAudioTrack([])] };
            const sources: ReturnType<typeof makeFakeSource>[] = [];
            const seeds: number[] = [];
            mockCreateBufferSource.mockImplementation(() => {
                const source = makeFakeSource();
                const index = sources.length;
                source.start.mockImplementation(() => {
                    seeds.push(ledger.nodes[0]!.gain.value);
                    if (index === 1 && failSecond) {
                        throw new Error('later source rejected');
                    }
                });
                sources.push(source);
                return source as unknown as AudioBufferSourceNode;
            });
            const active: AudioBufferSourceNode[] = [];
            const emit = () => scheduleAudioClips(6, 10, 0, new Set(), new Set(), active, defaultTransportState);
            if (failSecond) {
                expect(emit).toThrow('later source rejected');
            } else {
                emit();
            }
            expect(seeds).toEqual([0, 0]);
            expect(active).toEqual(failSecond ? [sources[0]] : sources);
            expect(ledger.nodes).toHaveLength(1);
            expect(ledger.nodes[0]!.operations.filter((operation) => operation === 'intrinsic')).toHaveLength(1);
            const firstEnd = sources[0]!.onended;
            expect(typeof firstEnd).toBe('function');
            (firstEnd as () => void)();
            expect(gainNodePool).toHaveLength(failSecond ? 1 : 0);
            if (!failSecond) {
                const lastEnd = sources[1]!.onended;
                expect(typeof lastEnd).toBe('function');
                (lastEnd as () => void)();
            }
            expect(active).toEqual([]);
            expect(gainNodePool).toEqual([ledger.nodes[0]]);
            expect(ledger.nodes[0]!.disconnect).toHaveBeenCalledOnce();
        });
    });

    it('sizes a clip spanning a tempo change by integrating the map, not one flat tempo', () => {
        // 120 BPM, halving to 60 at beat 10 — inside the clip (8..12). The audible
        // length is 2 beats at 120 (1 s) plus 2 beats at 60 (2 s) = 3 s. Dividing
        // the 4-beat span by the tempo at the playhead gave 2 s, so the clip ran
        // a whole second short while MIDI on the same beats did not.
        tempoMapStore.value = {
            changes: [
                { id: 'a', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'b', beat: 10, tempo: 60, curve: 'instant' },
            ],
        };
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([makeAudioClip()] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        expect(mockGetCachedAudioBuffer).toHaveBeenCalledWith({ bufferId: 'buf-1' });
        expect(fakeSource.start).toHaveBeenCalledTimes(1);
        const [when, offset, duration] = fakeSource.start.mock.calls[0]!;
        // Nothing before beat 8 changes tempo, so the start is unaffected: 8 beats
        // at 120 = 4 s. That is what isolates the duration as the failing quantity.
        expect(when).toBeCloseTo(4, 9);
        expect(offset).toBeCloseTo(0, 9);
        expect(duration).toBeCloseTo(3, 9);
        // Start and length come from the same mapping, so the clip ends exactly
        // where beat 12 lands: 10 beats at 120 (5 s) + 2 at 60 (2 s) = 7 s.
        expect(when + duration).toBeCloseTo(7, 9);
    });

    it('places a clip after a tempo change at the integrated beat time, not the flat one', () => {
        // The change sits between the playhead (beat 0) and the clip start (beat 8),
        // so it is the *start* that a flat rate got wrong: 4 beats at 120 (2 s) plus
        // 4 at 60 (4 s) = 6 s, where dividing 8 beats by the playhead tempo gave 4 s.
        tempoMapStore.value = {
            changes: [
                { id: 'a', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'b', beat: 4, tempo: 60, curve: 'instant' },
            ],
        };
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([makeAudioClip()] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        const [when, , duration] = fakeSource.start.mock.calls[0]!;
        expect(when).toBeCloseTo(6, 9);
        // The whole clip now sits at 60 BPM: 4 beats = 4 s.
        expect(duration).toBeCloseTo(4, 9);
        expect(when + duration).toBeCloseTo(10, 9);
    });

    // The frozen-track dedup must be keyed by track.id + frozenBufferId, not
    // track.id alone: an unfreeze → refreeze within one session (new
    // frozenBufferId, same id) must reschedule, while a repeat tick on the same
    // buffer stays deduped.
    it('dedups a frozen audio track per buffer and reschedules after a refreeze with a new buffer', () => {
        vi.mocked(scheduleFrozenTrack).mockReturnValue(true);
        const scheduledFrozenTracks = new Set<string>();

        trackStoreState.value = {
            tracks: [
                {
                    ...(makeAudioTrack([]) as Record<string, unknown>),
                    freezeState: { status: 'frozen', frozenBufferId: 'frozen-buffer-1' },
                },
            ],
        };
        scheduleAudioClips(0, 4, 0, new Set(), scheduledFrozenTracks, [], defaultTransportState);
        // Next tick, same buffer: still deduped.
        scheduleAudioClips(0.2, 4.2, 0.2, new Set(), scheduledFrozenTracks, [], defaultTransportState);
        expect(vi.mocked(scheduleFrozenTrack)).toHaveBeenCalledTimes(1);

        // Refreeze mid-session: same track.id, new frozen render.
        trackStoreState.value = {
            tracks: [
                {
                    ...(makeAudioTrack([]) as Record<string, unknown>),
                    freezeState: { status: 'frozen', frozenBufferId: 'frozen-buffer-2' },
                },
            ],
        };
        scheduleAudioClips(0.4, 4.4, 0.4, new Set(), scheduledFrozenTracks, [], defaultTransportState);

        expect(vi.mocked(scheduleFrozenTrack)).toHaveBeenCalledTimes(2);
        expect(scheduledFrozenTracks.has('track-1:frozen-buffer-1')).toBe(true);
        expect(scheduledFrozenTracks.has('track-1:frozen-buffer-2')).toBe(true);
    });

    // The frozen path's fifth argument must stay wired
    // (`floorsToWindowStart ? fromBeat : null`): a wrap emission must pass the
    // window's first beat (the floor holds the whole-arrangement buffer until it
    // is due), and a steady-state emission must pass null (a late join starts
    // immediately with due content).
    it('passes the window start to the frozen path on a wrap emission and null on a steady-state one', () => {
        const frozenTrack = {
            ...(makeAudioTrack([]) as Record<string, unknown>),
            freezeState: { status: 'frozen', frozenBufferId: 'frozen-buffer-1' },
        };
        trackStoreState.value = { tracks: [frozenTrack] };

        // Wrap emission: the window opens at loopStart while the playhead
        // stands negative-phase before it — the seam handover shape.
        scheduleAudioClips(4, 12, 3.8, new Set(), new Set(), [], {
            ...defaultTransportState,
            isLooping: true,
            loopStart: 4,
            loopEnd: 12,
        });
        expect(vi.mocked(scheduleFrozenTrack).mock.calls[0]?.[4]).toBe(4);

        // Steady-state emission: the window opens one look-ahead ahead of the
        // playhead, so the frozen buffer must not be floored.
        scheduleAudioClips(7.9, 8, 6, new Set(), new Set(), [], defaultTransportState);
        expect(vi.mocked(scheduleFrozenTrack).mock.calls[1]?.[4]).toBeNull();
    });

    it('skips non-audio clips and clips with no buffer id without scheduling a source', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        // A midi clip (type !== 'audio') and an audio clip missing its buffer id.
        mockResolveClips.mockReturnValue([
            makeAudioClip({ id: 'midi-1', type: 'midi', audioBufferId: undefined }),
            makeAudioClip({ id: 'audio-noid', type: 'audio', audioBufferId: undefined }),
        ] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        expect(mockCreateBufferSource).not.toHaveBeenCalled();
    });

    it('skips a muted clip', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockResolveClips.mockReturnValue([makeAudioClip({ muted: true })] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        expect(mockCreateBufferSource).not.toHaveBeenCalled();
    });

    it('starts an audio clip on a MIDI track through that track’s strip', () => {
        const source = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(source as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 16 } as AudioBuffer);
        const clip = {
            id: 'mixed-audio',
            trackId: 'midi-track',
            name: 'Imported WAV',
            type: 'audio',
            muted: false,
            audioBufferId: 'buf-1',
            regionStartBeat: 0,
            regionEndBeat: 4,
            sourceStartBeat: 0,
            startBeat: 0,
            endBeat: 4,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#fff',
            locked: false,
            stretchMode: 'off',
            stretchRatio: 1,
            loopEnabled: false,
            audioOffsetBeats: 0,
        } satisfies ReturnType<typeof resolveClipsWithComping>[number];
        mockResolveClips.mockReturnValue([clip]);
        trackStoreState.value = {
            tracks: [
                {
                    id: 'midi-track',
                    kind: 'midi',
                    muted: false,
                    sends: [],
                    clips: [clip],
                    freezeState: { status: 'unfrozen' },
                },
            ],
        };

        scheduleAudioClips(0, 4, 0, new Set(), new Set(), [], defaultTransportState);

        expect(source.start).toHaveBeenCalledTimes(1);
        expect(mockResolveClips).toHaveBeenCalledWith('midi-track', [clip]);
        expect(ensureTrackStrip).toHaveBeenCalledWith('midi-track');
    });

    it('skips non-track kinds, muted MIDI, and frozen MIDI owned by the note scheduler', () => {
        mockResolveClips.mockReturnValue([]);
        trackStoreState.value = {
            tracks: [
                {
                    id: 'bus-track',
                    kind: 'bus',
                    muted: false,
                    sends: [],
                    clips: [],
                    freezeState: { status: 'active' },
                },
                {
                    id: 'master-track',
                    kind: 'master',
                    muted: false,
                    sends: [],
                    clips: [],
                    freezeState: { status: 'active' },
                },
                {
                    id: 'muted-audio',
                    kind: 'audio',
                    muted: true,
                    sends: [],
                    clips: [],
                    freezeState: { status: 'active' },
                },
                {
                    id: 'muted-midi',
                    kind: 'midi',
                    muted: true,
                    sends: [],
                    clips: [],
                    freezeState: { status: 'active' },
                },
                {
                    id: 'frozen-midi',
                    kind: 'midi',
                    muted: false,
                    sends: [],
                    clips: [],
                    freezeState: { status: 'frozen', frozenBufferId: 'bake' },
                },
            ],
        };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        expect(mockCreateBufferSource).not.toHaveBeenCalled();
        expect(mockResolveClips).not.toHaveBeenCalled();
        expect(vi.mocked(scheduleFrozenTrack)).not.toHaveBeenCalled();
    });

    // A muted track's pre-fader (cue) sends need a source: without one the bus
    // is silent live while the export — which schedules these tracks — plays
    // them. The live strip's mute node (`postFaderGain`) sits downstream of the
    // pre-fader tap (`TrackNode.setMute`), so scheduling the source is what
    // restores live/offline agreement: the direct path stays muted by the
    // strip, not by the scheduler. Each case here observes the scheduled source
    // itself, because a source that never starts puts no signal on the send
    // whatever the node properties say. The mute/solo send topology those
    // sources feed is pinned at signal level.
    describe('muted tracks with pre-fader sends (#3651)', () => {
        const busTrack = {
            id: 'reverb-bus',
            kind: 'bus',
            muted: false,
            sends: [],
            clips: [],
            freezeState: { status: 'active' },
        };

        const mutedCueSource = (sends: unknown[]): unknown => ({
            ...(makeAudioTrack([]) as Record<string, unknown>),
            muted: true,
            sends,
        });

        function scheduleCueFixture(): { fakeSource: ReturnType<typeof makeFakeSource> } {
            const fakeSource = makeFakeSource();
            mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
            mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
            // Only the cue source carries the clip, so every source this
            // fixture starts belongs to the muted track.
            mockResolveClips.mockImplementation(((trackId: string) =>
                trackId === 'track-1' ? [makeAudioClip()] : []) as never);
            return { fakeSource };
        }

        it('schedules the source of a muted track whose pre-fader send feeds an existing bus', () => {
            const { fakeSource } = scheduleCueFixture();
            trackStoreState.value = {
                tracks: [busTrack, mutedCueSource([{ busId: 'reverb-bus', level: 0.7, preFader: true }])],
            };

            scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

            // The source exists and sounds — the only thing that can put
            // signal on the bus.
            expect(mockCreateBufferSource).toHaveBeenCalledTimes(1);
            expect(fakeSource.start).toHaveBeenCalledTimes(1);
            // And it is wired into the muted track's own strip input, whose
            // pre-fader tap feeds the send while the strip's mute node holds
            // the direct path silent.
            const strip = vi.mocked(ensureTrackStrip).mock.results[0]!.value as { gainNode: unknown };
            const ctx = vi.mocked(getAudioContext).mock.results[0]!.value;
            const fadeGain = ctx.createGain.mock.results[0]!.value;
            expect(fadeGain.connect).toHaveBeenCalledWith(strip.gainNode);
        });

        it('keeps a muted track whose only send is post-fader silent, because the mute node already kills it', () => {
            const { fakeSource } = scheduleCueFixture();
            trackStoreState.value = {
                tracks: [busTrack, mutedCueSource([{ busId: 'reverb-bus', level: 0.7, preFader: false }])],
            };

            scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

            expect(mockCreateBufferSource).not.toHaveBeenCalled();
            expect(fakeSource.start).not.toHaveBeenCalled();
        });

        it('keeps a muted track whose pre-fader send targets a bus that no longer exists silent', () => {
            const { fakeSource } = scheduleCueFixture();
            trackStoreState.value = {
                tracks: [mutedCueSource([{ busId: 'deleted-bus', level: 0.7, preFader: true }])],
            };

            scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

            expect(mockCreateBufferSource).not.toHaveBeenCalled();
            expect(fakeSource.start).not.toHaveBeenCalled();
        });

        it('keeps a disabled track silent even when its pre-fader send targets an enabled bus', () => {
            const { fakeSource } = scheduleCueFixture();
            trackStoreState.value = {
                tracks: [
                    busTrack,
                    {
                        ...(makeAudioTrack([]) as Record<string, unknown>),
                        disabled: true,
                        muted: false,
                        sends: [{ busId: 'reverb-bus', level: 0.7, preFader: true }],
                    },
                ],
            };

            scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

            expect(mockCreateBufferSource).not.toHaveBeenCalled();
            expect(fakeSource.start).not.toHaveBeenCalled();
        });

        it('keeps a muted track whose pre-fader send targets only a disabled bus silent', () => {
            const { fakeSource } = scheduleCueFixture();
            trackStoreState.value = {
                tracks: [
                    { ...busTrack, disabled: true },
                    mutedCueSource([{ busId: 'reverb-bus', level: 0.7, preFader: true }]),
                ],
            };

            scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

            expect(mockCreateBufferSource).not.toHaveBeenCalled();
            expect(fakeSource.start).not.toHaveBeenCalled();
        });

        // Solo keeps its stronger exclusion law in the engine: `setSoloGate`
        // closes `preFaderTap` itself, upstream of every send tap, so a
        // soloed-elsewhere track feeds nothing even though its sources run.
        // The scheduler never expresses solo on top of that — a second,
        // scheduler-level exclusion would double up the gates.
        it('stays solo-blind: a muted cue feeder is still scheduled while another track is soloed', () => {
            const { fakeSource } = scheduleCueFixture();
            trackStoreState.value = {
                tracks: [
                    busTrack,
                    {
                        id: 'lead',
                        kind: 'audio',
                        muted: false,
                        soloed: true,
                        sends: [],
                        clips: [],
                        freezeState: { status: 'active' },
                    },
                    mutedCueSource([{ busId: 'reverb-bus', level: 0.7, preFader: true }]),
                ],
            };

            scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

            expect(mockCreateBufferSource).toHaveBeenCalledTimes(1);
            expect(fakeSource.start).toHaveBeenCalledTimes(1);
        });

        it('schedules a muted track feeding a pre-fader sidechain route and keeps post-fader or bypassed targets silent', () => {
            const { fakeSource } = scheduleCueFixture();
            const targetTrack = {
                id: 'bass',
                kind: 'audio',
                muted: false,
                disabled: false,
                sends: [],
                clips: [],
                devices: [{ id: 'comp-1', type: 'builtin-sidechain-compressor', bypassed: false }],
                freezeState: { status: 'active' },
            };
            const mutedSource = mutedCueSource([]);
            trackStoreState.value = { tracks: [targetTrack, mutedSource] };

            sidechainStore.set({
                routes: [
                    {
                        id: 'sc-post',
                        sourceTrackId: 'track-1',
                        targetTrackId: 'bass',
                        targetDeviceId: 'comp-1',
                        targetParameterId: 'threshold',
                        gain: 1,
                        tap: 'post-fader',
                    },
                ],
            });
            scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);
            expect(mockCreateBufferSource).not.toHaveBeenCalled();

            sidechainStore.set({
                routes: [
                    {
                        id: 'sc-pre',
                        sourceTrackId: 'track-1',
                        targetTrackId: 'bass',
                        targetDeviceId: 'comp-1',
                        targetParameterId: 'threshold',
                        gain: 1,
                        tap: 'pre-fader',
                    },
                ],
            });
            trackStoreState.value = {
                tracks: [
                    {
                        ...targetTrack,
                        devices: [{ id: 'comp-1', type: 'builtin-sidechain-compressor', bypassed: true }],
                    },
                    mutedSource,
                ],
            };
            scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);
            expect(mockCreateBufferSource).not.toHaveBeenCalled();

            trackStoreState.value = { tracks: [targetTrack, mutedSource] };
            scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);
            expect(mockCreateBufferSource).toHaveBeenCalledTimes(1);
            expect(fakeSource.start).toHaveBeenCalledTimes(1);
        });
    });

    it('skips clips whose beat range falls entirely outside the scheduling window', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        // Clip at beats 8..12; window 0..4 → startBeat(8) > toBeat(4) → skipped.
        mockResolveClips.mockReturnValue([makeAudioClip({ id: 'future' })] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 4, 0, new Set(), new Set(), [], defaultTransportState);

        expect(mockCreateBufferSource).not.toHaveBeenCalled();

        // Clip at beats 0..2; window 4..8 → endBeat(2) < fromBeat(4) → skipped.
        mockResolveClips.mockReturnValue([makeAudioClip({ id: 'past', startBeat: 0, endBeat: 2 })] as never);
        scheduleAudioClips(4, 8, 0, new Set(), new Set(), [], defaultTransportState);
        expect(mockCreateBufferSource).not.toHaveBeenCalled();
    });

    it('does not reschedule a clip already in the scheduledAudioClipsSet', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockResolveClips.mockReturnValue([makeAudioClip()] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        const scheduled = new Set<string>();
        const active: AudioBufferSourceNode[] = [];
        scheduleAudioClips(0, 16, 0, scheduled, new Set(), active, defaultTransportState);
        expect(mockCreateBufferSource).toHaveBeenCalledTimes(1);

        scheduleAudioClips(0, 16, 0, scheduled, new Set(), active, defaultTransportState);

        expect(mockCreateBufferSource).toHaveBeenCalledTimes(1);
    });

    it('bails when trackStore.value is null', () => {
        trackStoreState.value = undefined as unknown as { tracks: unknown[] };
        expect(() => scheduleAudioClips(0, 4, 0, new Set(), new Set(), [], defaultTransportState)).not.toThrow();
        expect(mockCreateBufferSource).not.toHaveBeenCalled();
    });

    it('reads tempo map changes when present and tolerates an empty store', () => {
        // Exercise the default changes path; tempoMapStore mock supplies [] already.
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([makeAudioClip()] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);
        expect(fakeSource.start).toHaveBeenCalledTimes(1);
    });

    it('warns and dedups a clip whose buffer is missing and is not a recording clip', () => {
        mockGetCachedAudioBuffer.mockReturnValue(null);
        mockResolveClips.mockReturnValue([makeAudioClip({ name: 'Lost' })] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };
        const scheduled = new Set<string>();

        scheduleAudioClips(0, 16, 0, scheduled, new Set(), [], defaultTransportState);

        expect(notifyUser).toHaveBeenCalledWith('Missing audio for clip "Lost" — re-import the audio file', 'warning');
        // Deduped so a second tick does not re-notify.
        vi.mocked(notifyUser).mockClear();
        scheduleAudioClips(0, 16, 0, scheduled, new Set(), [], defaultTransportState);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('silently skips a missing recording clip (rec- prefix) without notifying', () => {
        mockGetCachedAudioBuffer.mockReturnValue(null);
        mockResolveClips.mockReturnValue([makeAudioClip({ audioBufferId: 'rec-123', name: 'Rec' })] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        expect(notifyUser).not.toHaveBeenCalled();
        expect(mockCreateBufferSource).not.toHaveBeenCalled();
    });

    // The scheduler deliberately keeps no dedup of its own. A local
    // "requested once, ever" Set made an asset permanently unfetchable after
    // one aborted transfer; AssetTransfer owns the dedup because only it knows
    // whether the request is still alive, and it re-opens the hash on abort.
    it('asks AssetTransfer for a missing asset on every tick while collaboration is enabled', () => {
        const requestAsset = vi.fn();
        collaborationAssetState.transfer = { requestAsset };
        collaborationAssetState.sessionActive = true;
        mockGetCachedAudioBuffer.mockReturnValue(null);
        mockResolveClips.mockReturnValue([makeAudioClip({ audioBufferId: 'buf-1', assetHash: 'hash-1' })] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };
        const scheduled = new Set<string>();

        scheduleAudioClips(0, 16, 0, scheduled, new Set(), [], defaultTransportState);
        scheduleAudioClips(0, 16, 0, scheduled, new Set(), [], defaultTransportState);

        expect(requestAsset).toHaveBeenCalledTimes(2);
        expect(requestAsset).toHaveBeenCalledWith('hash-1');
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('sets playbackRate when stretchMode is active and stretchRatio differs from 1', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([makeAudioClip({ stretchMode: 'timestretch', stretchRatio: 2 })] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        // Stretch doubles playback rate and halves the audible duration.
        expect((fakeSource.playbackRate as { value: number }).value).toBe(2);
        const [, offset, duration] = fakeSource.start.mock.calls[0]!;
        // Timeline duration 4 beats / 2 bps = 2 s; *stretch 2 = 4 s.
        expect(duration).toBeCloseTo(4, 6);
        expect(offset).toBeCloseTo(0, 6);
    });

    /// The live half of the source-seconds law, pinned so it cannot drift back
    /// into agreement with the defect the export carried: `start`'s duration
    /// argument is measured in the source buffer's own time, so a clip that
    /// occupies two seconds of timeline at half speed asks for one second of
    /// material.
    it('asks for the source seconds a half-speed clip consumes, not its destination span', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([makeAudioClip({ stretchMode: 'timestretch', stretchRatio: 0.5 })] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        expect((fakeSource.playbackRate as { value: number }).value).toBe(0.5);
        const [, , duration] = fakeSource.start.mock.calls[0]!;
        // Timeline duration 4 beats / 2 bps = 2 s; *stretch 0.5 = 1 s of material.
        expect(duration).toBeCloseTo(1, 6);
    });

    /// The stored ratio is finiteness-checked at its write paths but never
    /// range-checked: hydration validates it is a finite number, a stem import
    /// stores `projectTempo / sourceTempo`, and the UI edit clamp ([0.25, 4],
    /// Arrangement `clampRatio`) never sees those. Without the shared bound, a
    /// raw 0 would divide the pre-roll and span arithmetic into NaN/Infinity and
    /// every comparison below would fall false, so the clip would enter the
    /// do-not-start branch and be silently dropped — while the offline bounce
    /// clamps the same ratio and plays it. A negative ratio would make
    /// `playDuration` negative and drop it the same way; a huge one would reach
    /// `playbackRate` raw. Each row must schedule at the bounded rate the
    /// projector bounces at, not vanish.
    it.each([
        { name: 'zero', raw: 0, expectedRate: 0.01, expectedMaterialSeconds: 0.02 },
        { name: 'negative', raw: -2, expectedRate: 0.01, expectedMaterialSeconds: 0.02 },
        { name: 'far past the ceiling', raw: 10_000, expectedRate: 100, expectedMaterialSeconds: 100 },
    ])(
        'schedules a clip with a $name stretch ratio at the bounded rate instead of dropping it',
        ({ raw, expectedRate, expectedMaterialSeconds }) => {
            const fakeSource = makeFakeSource();
            mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
            mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
            mockResolveClips.mockReturnValue([
                makeAudioClip({ stretchMode: 'timestretch', stretchRatio: raw }),
            ] as never);
            trackStoreState.value = { tracks: [makeAudioTrack([])] };

            scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

            // The clip plays — exactly one start, never the do-not-start branch.
            expect(fakeSource.start).toHaveBeenCalledTimes(1);
            expect((fakeSource.playbackRate as { value: number }).value).toBe(expectedRate);
            // Timeline span 4 beats / 2 bps = 2 s; material = span * rate
            // except where the 100 s buffer bounds it first (rate 100: 100/100
            // = 1 s of timeline = 100 s of material, exactly the buffer).
            const [, offset, duration] = fakeSource.start.mock.calls[0]!;
            expect(offset).toBeCloseTo(0, 6);
            expect(duration).toBeCloseTo(expectedMaterialSeconds, 6);
        }
    );

    /// Conformance gate — LIVE side. Do not delete without replacing.
    ///
    /// The scheduler must realise every clip at the rate the shared kernel
    /// produces, because that kernel is also what the offline projector routes
    /// through — the mix you monitor is the mix you bounce. The offline routing
    /// and the law itself are pinned against the same kernel. If either runtime
    /// re-forks its bound, one of these trips.
    it.each([0, -2, 0.005, 1, 2, 99, 100, 1000])(
        'realises a stored stretch ratio of %d at exactly the shared-law rate',
        (raw) => {
            const fakeSource = makeFakeSource();
            mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
            mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
            mockResolveClips.mockReturnValue([
                makeAudioClip({ stretchMode: 'timestretch', stretchRatio: raw }),
            ] as never);
            trackStoreState.value = { tracks: [makeAudioTrack([])] };

            scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

            expect(fakeSource.start).toHaveBeenCalledTimes(1);
            expect((fakeSource.playbackRate as { value: number }).value).toBe(boundStretchRatio(raw));
        }
    );

    /// The stretchMode gate is scheduler policy, not part of the bound law:
    /// an `off` clip must keep ignoring even a corrupt stored ratio, exactly
    /// as the offline projector does.
    it('ignores a corrupt stored ratio when stretchMode is off', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([makeAudioClip({ stretchMode: 'off', stretchRatio: 10_000 })] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        // playbackRate is left untouched at its default.
        expect((fakeSource.playbackRate as { value: number }).value).toBe(1);
        const [, , duration] = fakeSource.start.mock.calls[0]!;
        // Unstretched: 2 s of timeline = 2 s of material.
        expect(duration).toBeCloseTo(2, 6);
    });

    /// The envelope must arrive as the curve's breakpoints and leave as a ramp
    /// series on the param, on the same beat→time map the fades use: one
    /// sampled value pinned on `gain.value` would play a rising curve flat for
    /// the clip's whole length.
    it('schedules the envelope curve as a ramp series on its own gain node', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        // A fade-up drawn across the clip's whole 4-beat span.
        vi.mocked(getGainEnvelopeSeries).mockReturnValue([
            { beatOffset: 0, gainDb: -12 },
            { beatOffset: 4, gainDb: 0 },
        ]);
        mockResolveClips.mockReturnValue([makeAudioClip()] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        // The envelope node is acquired after the fade gain.
        const ctx = vi.mocked(getAudioContext).mock.results[0]!.value;
        const fadeGain = ctx.createGain.mock.results[0]!.value;
        const envGain = ctx.createGain.mock.results[1]!.value;
        // Clip spans beats 8–12 at 2 beats/s, now 0: anchors at 4 s and 6 s.
        // exponentialRampToValueAtTime is the law match — exponential in
        // amplitude is linear in dB, the curve's own interpolation.
        expect(envGain.gain.setValueAtTime).toHaveBeenCalledWith(10 ** (-12 / 20), 4);
        expect(envGain.gain.exponentialRampToValueAtTime).toHaveBeenCalledWith(10 ** (0 / 20), 6);
        // The fade param is untouched by the envelope: two curves on one node
        // multiply only through two nodes.
        expect(fadeGain.gain.setValueAtTime).not.toHaveBeenCalledWith(10 ** (-12 / 20), 4);
    });

    /// The curve between anchors, not just its ends: a midpoint breakpoint
    /// inside the iteration lands at its own time and value.
    it('lands every interior envelope breakpoint at its own time', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        vi.mocked(getGainEnvelopeSeries).mockReturnValue([
            { beatOffset: 0, gainDb: -12 },
            { beatOffset: 2, gainDb: -6 },
            { beatOffset: 4, gainDb: 0 },
        ]);
        mockResolveClips.mockReturnValue([makeAudioClip()] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        const ctx = vi.mocked(getAudioContext).mock.results[0]!.value;
        const envGain = ctx.createGain.mock.results[1]!.value;
        expect(envGain.gain.setValueAtTime).toHaveBeenCalledWith(10 ** (-12 / 20), 4);
        expect(envGain.gain.exponentialRampToValueAtTime).toHaveBeenCalledWith(10 ** (-6 / 20), 5);
        expect(envGain.gain.exponentialRampToValueAtTime).toHaveBeenCalledWith(1, 6);
    });

    /// Transport starts mid-clip, so the sound begins mid-curve. The fold holds
    /// the curve at the moment sound starts — the value the curve carries
    /// there, on its own interpolation — rather than stepping from the span's
    /// first value.
    it('holds the curve at the moment sound begins on a mid-clip start', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        vi.mocked(getGainEnvelopeSeries).mockReturnValue([
            { beatOffset: 0, gainDb: -12 },
            { beatOffset: 4, gainDb: 0 },
        ]);
        mockResolveClips.mockReturnValue([makeAudioClip()] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };
        // Playback is anchored at beat 10 — inside the clip — so the clip's
        // head (beat 8) landed at `now` - 1 s and the curve spans 4…6 s.
        vi.mocked(getCurrentTime).mockReturnValue(5);

        scheduleAudioClips(0, 16, 10, new Set(), new Set(), [], defaultTransportState);

        const ctx = vi.mocked(getAudioContext).mock.results[0]!.value;
        const envGain = ctx.createGain.mock.results[1]!.value;
        // Held at -6 dB (halfway up the -12 → 0 dB ramp) where sound begins,
        // then continues the curve to unity at the clip's end. The held value
        // is interpolated on the ramp's own law, so it is compared by
        // magnitude, not bit-for-bit.
        expect(envGain.gain.setValueAtTime).toHaveBeenCalledWith(expect.closeTo(10 ** (-6 / 20), 9), 5);
        expect(envGain.gain.exponentialRampToValueAtTime).toHaveBeenCalledWith(1, 6);
        expect(envGain.gain.setValueAtTime).not.toHaveBeenCalledWith(10 ** (-12 / 20), 5);
    });

    /// The live path must fold `clip.gain` into its fade gain the way the
    /// offline render does: fades ramp toward and from the clip's own level,
    /// not unity, so a Clip Gain drag or a Normalize is audible in monitoring.
    it('folds clip.gain into the fade gain plateau, as the offline render does', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([makeAudioClip({ gain: 0.5, fadeInBeats: 2, fadeOutBeats: 2 })] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        const ctx = vi.mocked(getAudioContext).mock.results[0]!.value;
        const fadeGain = ctx.createGain.mock.results[0]!.value;
        // Fade-in: 0 at effectiveStart(4), ramping to the clip's level (0.5) at
        // fadeInEnd = 4 + 2 beats / 2 bps = 5 — not to unity.
        expect(fadeGain.gain.setValueAtTime).toHaveBeenCalledWith(0, 4);
        expect(fadeGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0.5, 5);
        // Fade-out: holds the clip's level at fadeOutStart(5), ramps to 0 at clipEnd(6).
        expect(fadeGain.gain.setValueAtTime).toHaveBeenCalledWith(0.5, 5);
        expect(fadeGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, 6);
        // No call may target the unity plateau a gain-blind scheduler would use.
        expect(fadeGain.gain.linearRampToValueAtTime).not.toHaveBeenCalledWith(1, 5);
        expect(fadeGain.gain.setValueAtTime).not.toHaveBeenCalledWith(1, 5);
    });

    /// With no drawn fades the micro-fade ramps must also peak at the clip's
    /// level, or a gained-down clip would play its body at unity between the
    /// anti-click ramps.
    it('peaks the anti-click micro-fades at clip.gain when no fades are drawn', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([makeAudioClip({ gain: 0.25 })] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        const ctx = vi.mocked(getAudioContext).mock.results[0]!.value;
        const fadeGain = ctx.createGain.mock.results[0]!.value;
        // Micro fade-in: 0 at effectiveStart(4) ramping to clip gain at 4.003.
        expect(fadeGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0.25, 4 + 0.003);
        // Micro fade-out: clip gain held at 6 - 0.003, ramping to 0 at 6.
        expect(fadeGain.gain.setValueAtTime).toHaveBeenCalledWith(0.25, 6 - 0.003);
        expect(fadeGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, 6);
        expect(fadeGain.gain.linearRampToValueAtTime).not.toHaveBeenCalledWith(1, expect.anything());
        expect(fadeGain.gain.setValueAtTime).not.toHaveBeenCalledWith(1, expect.anything());
    });

    // beatToAudioTime (which computes iterStartTime) and the `now =
    // getCurrentTime()` read are independent calls. The late-start branch is
    // only reachable when real wall-clock time advances between them — so the
    // mock must return an incrementing value per call, not a constant.

    it('starts mid-buffer when iterStartTime is in the past and the clip has not finished', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([makeAudioClip()] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };
        // Call sequence: beatToAudioTime→10, now→15 (elapsed = 5 s past iterStartTime).
        // Clip 8..12 at timeline bps 2 → iterStartTime = 10 + 8/2 = 14.
        let call = 0;
        vi.mocked(getCurrentTime).mockImplementation(() => (call++ === 0 ? 10 : 15));

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        expect(fakeSource.start).toHaveBeenCalledTimes(1);
        const [when, offset, duration] = fakeSource.start.mock.calls[0]!;
        expect(when).toBe(15); // started at "now"
        // bufferOffset = elapsed(15-14=1)*stretch(1) + audioOffset(0) = 1.
        expect(offset).toBeCloseTo(1, 6);
        // remaining = playDuration*stretch + audioOffset - bufferOffset = 2 + 0 - 1 = 1.
        expect(duration).toBeCloseTo(1, 6);
    });

    it('releases resources and skips when a late-start clip has already finished playing', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([makeAudioClip()] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };
        // iterStartTime = 0 + 8/2 = 4; now = 100 → elapsed 96, far past clip end.
        let call = 0;
        vi.mocked(getCurrentTime).mockImplementation(() => (call++ === 0 ? 0 : 100));

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        expect(fakeSource.start).not.toHaveBeenCalled();
    });

    it('starts mid-buffer with an audio content offset folded into the buffer offset', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        // clipBeatsPerSecond = 120/60 = 2; audioOffset 2 beats → 1 s.
        mockResolveClips.mockReturnValue([makeAudioClip({ audioOffsetBeats: 2 })] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };
        // iterStartTime = 0 + 8/2 = 4; now = 5 → elapsed 1.
        let call = 0;
        vi.mocked(getCurrentTime).mockImplementation(() => (call++ === 0 ? 0 : 5));

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        const [when, offset] = fakeSource.start.mock.calls[0]!;
        expect(when).toBe(5);
        // elapsed*stretch(1) + audioOffsetSeconds(1) = 2.
        expect(offset).toBeCloseTo(2, 6);
    });

    /// A clip slipped past the head of its own file. Both write paths reach a
    /// negative `audioOffsetBeats` unfloored — `slipClipContent` stores the slid
    /// value as-is, and `trimClipStart` adds a negative delta on a leftward
    /// left-edge drag — and the store sanitiser checks only finiteness. Handing
    /// that number to `start()` is a `RangeError` by specification, and this
    /// call sits in the scheduler tick under a `try`/`finally` with no `catch`,
    /// so the throw would also skip that tick's automation, VCA and modulation
    /// passes. The answer is the professional one, and the one the export
    /// bounces: silence across the negative span, then the file from sample 0.
    it('pre-rolls silence for a negative audio offset instead of throwing', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        // clipBeatsPerSecond = 120/60 = 2; audioOffset -1 beat → -0.5 s.
        mockResolveClips.mockReturnValue([makeAudioClip({ audioOffsetBeats: -1 })] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        expect(() => {
            scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);
        }).not.toThrow();

        const [when, offset, duration] = fakeSource.start.mock.calls[0]!;
        // Clip head is at beat 8 → 4.0 s; the 0.5 s of missing material is
        // crossed on the timeline before anything sounds.
        expect(when).toBeCloseTo(4.5, 6);
        // Entry into the file is its first sample, never a negative seek.
        expect(offset).toBeCloseTo(0, 6);
        // The tail stays put, so the pre-roll shortens the sound: the clip's
        // 2.0 s span less the 0.5 s of silence at its head.
        expect(duration).toBeCloseTo(1.5, 6);
    });

    /// When the offset doesn't just eat into the buffer but clears the whole
    /// thing: `sourceOffsetSeconds` (5 s) alone exceeds the 0.25 s buffer, so
    /// `(buffer.duration - sourceOffsetSeconds) / stretchRatio` goes negative
    /// and wins the `Math.min` over the untouched 2 s iteration span, driving
    /// `playDuration` below zero. Nothing audible remains, so the source must
    /// never start and both pooled GainNodes must come back rather than leak
    /// into a disposed graph.
    it('releases both gain nodes and never starts a source when the offset clears a short buffer', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 0.25 } as AudioBuffer);
        // An envelope curve so an envGainNode is also acquired, exercising both
        // pool slots this guard is responsible for releasing.
        vi.mocked(getGainEnvelopeSeries).mockReturnValue([{ beatOffset: 0, gainDb: 3 }]);
        // clipBeatsPerSecond = 2; audioOffsetBeats 10 → 5 s into a 0.25 s buffer.
        mockResolveClips.mockReturnValue([makeAudioClip({ audioOffsetBeats: 10 })] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        expect(fakeSource.start).not.toHaveBeenCalled();
        expect(gainNodePool).toHaveLength(2);
    });

    it('moves the start across a tempo change while leaving the buffer content offset alone', () => {
        // The two conversions in this path answer different questions and must not
        // be unified. `when` is a timeline position, so it integrates the map. The
        // buffer offset is a seek into recorded audio, which was rendered at one
        // fixed rate and knows nothing about the project's later tempo changes —
        // integrating the map there would seek to the wrong sample.
        // 120 from the origin, 60 at beat 4 — before the clip, so it moves the
        // start — and 30 at beat 9, inside the two offset beats, so the flat rate
        // and the integral genuinely disagree about the offset.
        tempoMapStore.value = {
            changes: [
                { id: 'a', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'b', beat: 4, tempo: 60, curve: 'instant' },
                { id: 'c', beat: 9, tempo: 30, curve: 'instant' },
            ],
        };
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([makeAudioClip({ audioOffsetBeats: 2 })] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        const [when, offset] = fakeSource.start.mock.calls[0]!;
        // 4 beats at 120 (2 s) + 4 at 60 (4 s). A flat rate placed it at 4 s.
        expect(when).toBeCloseTo(6, 9);
        // 2 offset beats at the clip's own rate of 60 BPM = 2 s. Integrating the
        // map over beats 8..10 would give 1 s + 2 s and seek a second too deep.
        expect(offset).toBeCloseTo(2, 9);
    });

    it('schedules three original source parts in one cut loop window once and retires every node', () => {
        const sources: (ReturnType<typeof makeFakeSource> & { stop: ReturnType<typeof vi.fn> })[] = [];
        mockCreateBufferSource.mockImplementation(() => {
            const source = { ...makeFakeSource(), stop: vi.fn() };
            sources.push(source);
            return source as unknown as AudioBufferSourceNode;
        });
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([
            makeAudioClip({
                startBeat: 2,
                endBeat: 6,
                loopEnabled: true,
                loopLength: 4,
                loopOriginBeat: 0,
                stretchMode: 'timestretch',
                stretchRatio: 2,
                audioOffsetSeconds: 1.5,
                audioLoopStartSeconds: 0,
                audioLoopPassEntrySeconds: 0.5,
                audioLoopPassOriginBeat: 1,
            }),
        ] as ReturnType<typeof resolveClipsWithComping>);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };
        const scheduled = new Set<string>();
        const active: AudioBufferSourceNode[] = [];

        scheduleAudioClips(0, 8, 0, scheduled, new Set(), active, defaultTransportState);

        expect(mockCreateBufferSource).toHaveBeenCalledTimes(3);
        expect(sources.map((source) => source.start.mock.calls)).toEqual([[[1, 1.5, 2]], [[2, 0, 1]], [[2.5, 0.5, 1]]]);
        expect(active).toEqual(sources);
        scheduleAudioClips(0, 8, 0, scheduled, new Set(), active, defaultTransportState);
        expect(mockCreateBufferSource).toHaveBeenCalledTimes(3);
        const context = getAudioContext();
        if (!context) {
            throw new Error('Expected the scheduler audio context');
        }
        stopActiveSources(active, context);
        for (const source of sources) {
            expect(source.stop).toHaveBeenCalledExactlyOnceWith(0.005);
        }
        expect(active).toEqual([]);
        for (const source of sources) {
            expect(typeof source.onended).toBe('function');
            if (typeof source.onended === 'function') {
                source.onended();
            }
        }
        expect(active).toEqual([]);
    });

    it.each([0, 1])('reads canonical source second %s after placement crosses a tempo change', (sourceSeconds) => {
        tempoMapStore.value = {
            changes: [
                { id: 'a', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'b', beat: 4, tempo: 60, curve: 'instant' },
            ],
        };
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        const clips = [makeAudioClip({ audioOffsetBeats: 2, audioOffsetSeconds: sourceSeconds })] as ReturnType<
            typeof resolveClipsWithComping
        >;
        mockResolveClips.mockReturnValue(clips);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        expect(fakeSource.start).toHaveBeenCalledTimes(1);
        const [when, offset, duration] = fakeSource.start.mock.calls[0]!;
        expect(when).toBeCloseTo(6, 9);
        expect(offset).toBe(sourceSeconds);
        expect(duration).toBeCloseTo(4, 9);
    });

    it('schedules one source per loop iteration, advancing the start time by loopLength', () => {
        const sources = [makeFakeSource(), makeFakeSource()];
        mockCreateBufferSource.mockReturnValueOnce(sources[0]! as never);
        mockCreateBufferSource.mockReturnValueOnce(sources[1]! as never);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        // Visual span 8..16 (8 beats); loopLength 4 → 2 iterations.
        mockResolveClips.mockReturnValue([
            makeAudioClip({ startBeat: 8, endBeat: 16, loopEnabled: true, loopLength: 4 }),
        ] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 24, 0, new Set(), new Set(), [], defaultTransportState);

        expect(mockCreateBufferSource).toHaveBeenCalledTimes(2);
        // Timeline bps 2: iter 0 start = 8/2 = 4; iter 1 start = 12/2 = 6.
        expect(sources[0]!.start.mock.calls[0]![0]).toBeCloseTo(4, 6);
        expect(sources[1]!.start.mock.calls[0]![0]).toBeCloseTo(6, 6);
        // Each iteration duration = loopLen 4 beats / 2 bps = 2 s.
        expect(sources[0]!.start.mock.calls[0]![2]).toBeCloseTo(2, 6);
        expect(sources[1]!.start.mock.calls[0]![2]).toBeCloseTo(2, 6);
    });

    it('caps iterations at the visual clip length when loopLength is larger than the remainder', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        // Visual 8..11 (3 beats); loopLength 2 → ceil(3/2) = 2 iterations, second
        // iteration iterStartBeat 10 < endBeat 11, remaining = 1 beat.
        mockResolveClips.mockReturnValue([
            makeAudioClip({ startBeat: 8, endBeat: 11, loopEnabled: true, loopLength: 2 }),
        ] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        expect(mockCreateBufferSource).toHaveBeenCalledTimes(2);
    });

    it('bounds malformed persisted loop expansion at the shared maximum iteration count', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([
            makeAudioClip({ startBeat: 0, endBeat: 10, loopEnabled: true, loopLength: 1 / 4097 }),
        ] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 11, 0, new Set(), new Set(), [], defaultTransportState);

        expect(mockCreateBufferSource).toHaveBeenCalledTimes(4096);
    });

    it('allocates only loop occurrences intersecting the live scheduler window', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([
            makeAudioClip({ startBeat: 0, endBeat: 10, loopEnabled: true, loopLength: 1 / 480 }),
        ] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };
        const scheduled = new Set<string>();

        scheduleAudioClips(4, 4.01, 4, scheduled, new Set(), [], defaultTransportState);

        expect(mockCreateBufferSource).toHaveBeenCalledTimes(5);

        scheduleAudioClips(4, 4.01, 4, scheduled, new Set(), [], defaultTransportState);
        expect(mockCreateBufferSource).toHaveBeenCalledTimes(5);

        scheduleAudioClips(4.01, 4.02, 4.01, scheduled, new Set(), [], defaultTransportState);
        expect(mockCreateBufferSource.mock.calls.length).toBeGreaterThan(5);
        expect(mockCreateBufferSource.mock.calls.length).toBeLessThan(12);
    });

    it('breaks the loop when an iteration starts at or past clip end', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        // Visual 8..9 (1 beat); loopLength 1 → maxIterations = ceil(1/1) = 1.
        // First iterStartBeat = 8 < 9 → runs; second would be 9 >= 9 → break.
        mockResolveClips.mockReturnValue([
            makeAudioClip({ startBeat: 8, endBeat: 9, loopEnabled: true, loopLength: 1 }),
        ] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        expect(mockCreateBufferSource).toHaveBeenCalledTimes(1);
    });

    it('applies a linear fade-in ramp when fadeInBeats > 0 and the start lands before fade end', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([makeAudioClip({ fadeInBeats: 2 })] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        // fadeGain is the first createGain(); capture its ramp targets.
        const ctx = vi.mocked(getAudioContext).mock.results[0]!.value;
        const fadeGain = ctx.createGain.mock.results[0]!.value;
        // fadeInEnd = iterStartTime(4) + 2 beats / clipBps(2) = 4 + 1 = 5.
        expect(fadeGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(1, 5);
        // progressRatio 0 at effectiveStart(4) → starts at 0.
        expect(fadeGain.gain.setValueAtTime).toHaveBeenCalledWith(0, 4);
    });

    /// Live must cap each fade at half the audible play duration, the offline
    /// half-duration clamp: using the raw fade length (`iterStartTime +
    /// fadeInSeconds`) would put a 2-beat clip with a 1.6-beat fade-in at full
    /// level by midpoint while monitoring was still ramping (~80%). Both
    /// schedule paths must reach plateau at the same instant without changing
    /// the stored fade.
    it('reaches the fade-in plateau at the same instant live and offline do when the fade exceeds half the clip', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([makeAudioClip({ startBeat: 8, endBeat: 10, fadeInBeats: 1.6 })] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        const ctx = vi.mocked(getAudioContext).mock.results[0]!.value;
        const fadeGain = ctx.createGain.mock.results[0]!.value;
        // 2 beats at 120 BPM = 1 s playDuration. Requested fade = 1.6 beats = 0.8 s.
        // Clip head is beat 8 = 4 s. Offline: min(max(0.003, 0.8), 0.5) = 0.5.
        const clipStartSeconds = 4;
        const playDurationSeconds = 1;
        const requestedFadeInSeconds = 1.6 / 2;
        const offlinePlateauSeconds =
            clipStartSeconds +
            clampClipFadeInDurationSeconds(requestedFadeInSeconds, playDurationSeconds, MICRO_FADE_SECONDS);

        expect(offlinePlateauSeconds).toBe(clipStartSeconds + playDurationSeconds * 0.5);
        expect(fadeGain.gain.setValueAtTime).toHaveBeenCalledWith(0, clipStartSeconds);
        expect(fadeGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(1, offlinePlateauSeconds);
        expect(fadeGain.gain.linearRampToValueAtTime).not.toHaveBeenCalledWith(
            1,
            clipStartSeconds + requestedFadeInSeconds
        );
    });

    /// With pre-roll the clip-head and sound-start origins disagree: clamping
    /// the full clip-head fade span and adding it to `iterStartTime` would place
    /// the plateau earlier than clamping the fade remaining after playback start
    /// (`userEndSec - startSec`) at sound start. A fade longer than half the
    /// remaining playDuration must reach plateau from sound start, as the bounce
    /// does.
    it('reaches the fade-in plateau from sound start when pre-roll leaves a fade longer than half remaining playDuration', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        // 2-beat clip (1 s). audioOffsetBeats -0.5 → 0.25 s pre-roll.
        // Remaining playDuration 0.75 s, half = 0.375 s. 2-beat fade-in is
        // 1 s from the clip head, 0.75 s remaining after sound start.
        mockResolveClips.mockReturnValue([
            makeAudioClip({ startBeat: 8, endBeat: 10, fadeInBeats: 2, audioOffsetBeats: -0.5 }),
        ] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        const ctx = vi.mocked(getAudioContext).mock.results[0]!.value;
        const fadeGain = ctx.createGain.mock.results[0]!.value;
        const clipHeadSeconds = 4;
        const preRollSeconds = 0.25;
        const soundStartTime = clipHeadSeconds + preRollSeconds;
        const playDurationSeconds = 1 - preRollSeconds;
        const userFadeEndSeconds = clipHeadSeconds + 1;
        const plateauSeconds =
            soundStartTime +
            clampClipFadeInDurationSeconds(
                userFadeEndSeconds - soundStartTime,
                playDurationSeconds,
                MICRO_FADE_SECONDS
            );
        const wrongLivePlateauSeconds =
            clipHeadSeconds +
            clampClipFadeInDurationSeconds(
                userFadeEndSeconds - clipHeadSeconds,
                playDurationSeconds,
                MICRO_FADE_SECONDS
            );

        expect(plateauSeconds).toBe(soundStartTime + playDurationSeconds * 0.5);
        expect(wrongLivePlateauSeconds).not.toBe(plateauSeconds);
        expect(fadeGain.gain.setValueAtTime).toHaveBeenCalledWith(0, soundStartTime);
        expect(fadeGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(1, plateauSeconds);
        expect(fadeGain.gain.linearRampToValueAtTime).not.toHaveBeenCalledWith(1, wrongLivePlateauSeconds);
        expect(fadeGain.gain.linearRampToValueAtTime).not.toHaveBeenCalledWith(1, userFadeEndSeconds);
    });

    /// Fade-out pin: 2-beat clip, 1.6-beat fade-out. Both schedule paths must
    /// hold the plateau until the midpoint, not the unclamped earlier start.
    /// Unhooking `clampClipFadeOutStartSeconds` lands the hold at 4.2 s instead
    /// of 4.5 s.
    it('holds the fade-out plateau until the midpoint when the fade-out exceeds half the clip', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([makeAudioClip({ startBeat: 8, endBeat: 10, fadeOutBeats: 1.6 })] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        const ctx = vi.mocked(getAudioContext).mock.results[0]!.value;
        const fadeGain = ctx.createGain.mock.results[0]!.value;
        const playbackStartSeconds = 4;
        const playDurationSeconds = 1;
        const clipEndSeconds = 5;
        const unclampedFadeOutStartSeconds = clipEndSeconds - 1.6 / 2;
        const clampedFadeOutStartSeconds = clampClipFadeOutStartSeconds(
            unclampedFadeOutStartSeconds,
            playbackStartSeconds,
            playDurationSeconds
        );

        expect(clampedFadeOutStartSeconds).toBe(playbackStartSeconds + playDurationSeconds * 0.5);
        expect(fadeGain.gain.setValueAtTime).toHaveBeenCalledWith(1, clampedFadeOutStartSeconds);
        expect(fadeGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, clipEndSeconds);
        expect(fadeGain.gain.setValueAtTime).not.toHaveBeenCalledWith(1, unclampedFadeOutStartSeconds);
    });

    it('stretches a fade-in that spans a tempo change by integrating the map', () => {
        // A fade is a length in beats, so a tempo change inside it changes how long
        // it lasts. 120 BPM halving to 60 at beat 9, with the fade running 8..10:
        // 0.5 s for the first beat plus 1 s for the second. Dividing 2 beats by the
        // flat rate gave 1 s, so the ramp finished half a second early and the fade
        // audibly outran the audio it was shaping.
        tempoMapStore.value = {
            changes: [
                { id: 'a', beat: 0, tempo: 120, curve: 'instant' },
                { id: 'b', beat: 9, tempo: 60, curve: 'instant' },
            ],
        };
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([makeAudioClip({ fadeInBeats: 2 })] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        const ctx = vi.mocked(getAudioContext).mock.results[0]!.value;
        const fadeGain = ctx.createGain.mock.results[0]!.value;
        // Nothing before beat 8 changes, so iterStartTime is still 4 — which is what
        // isolates the fade length as the failing quantity. fadeInEnd = 4 + 1.5.
        expect(fadeGain.gain.setValueAtTime).toHaveBeenCalledWith(0, 4);
        expect(fadeGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(1, 5.5);
    });

    it('jumps the fade gain to 1 when the effective start is already past the fade-in end', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([makeAudioClip({ fadeInBeats: 2 })] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };
        // iterStartTime = 0 + 8/2 = 4; fadeInEnd = 4 + 2/2 = 5. Late start with
        // now = 5 → elapsed 1 (< playDuration 2, so the clip still plays) and
        // effectiveStart 5 >= fadeInEnd 5 → gain jumps straight to 1 (no ramp).
        let call = 0;
        vi.mocked(getCurrentTime).mockImplementation(() => (call++ === 0 ? 0 : 5));

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        const ctx = vi.mocked(getAudioContext).mock.results[0]!.value;
        const fadeGain = ctx.createGain.mock.results[0]!.value;
        expect(fadeGain.gain.setValueAtTime).toHaveBeenCalledWith(1, 5);
    });

    /// A drawn fade-in with a negative offset: a pre-roll (from the negative
    /// offset) longer than the drawn fade window pushes `effectiveStart` past
    /// `fadeInEnd`, and a bare `setValueAtTime(1, …)` jump would start the
    /// source at unity on a discontinuity. Drawing a fade is the gesture that
    /// says "no click here", so the same micro anti-click ramp an undrawn fade
    /// gets is substituted.
    it('applies a micro fade instead of a bare jump when pre-roll outruns a drawn fade-in', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        // fadeInBeats 1 → 0.5 s fade window (iterStartTime 4 → fadeInEnd 4.5).
        // audioOffsetBeats -2 → clipAudioOffsetSeconds -1 s → preRollSeconds 1 s,
        // which outruns the fade and pushes effectiveStart to 5 (past fadeInEnd).
        mockResolveClips.mockReturnValue([makeAudioClip({ fadeInBeats: 1, audioOffsetBeats: -2 })] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        const ctx = vi.mocked(getAudioContext).mock.results[0]!.value;
        const fadeGain = ctx.createGain.mock.results[0]!.value;
        expect(fadeGain.gain.setValueAtTime).toHaveBeenCalledWith(0, 5);
        expect(fadeGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(1, 5.003);
        expect(fadeGain.gain.setValueAtTime).not.toHaveBeenCalledWith(1, 5);
    });

    it('applies a micro fade-in when there is no explicit fade-in (fadeInBeats === 0)', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([makeAudioClip({ fadeInBeats: 0 })] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        const ctx = vi.mocked(getAudioContext).mock.results[0]!.value;
        const fadeGain = ctx.createGain.mock.results[0]!.value;
        // Micro-fade: start at 0 (effectiveStart 4), ramp to 1 at 4 + 0.003.
        expect(fadeGain.gain.setValueAtTime).toHaveBeenCalledWith(0, 4);
        expect(fadeGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(1, 4 + 0.003);
    });

    it('applies a linear fade-out ramp when fadeOutBeats > 0 on the last iteration', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([makeAudioClip({ fadeOutBeats: 2 })] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        const ctx = vi.mocked(getAudioContext).mock.results[0]!.value;
        const fadeGain = ctx.createGain.mock.results[0]!.value;
        // clipEndTime = beatToAudioTime(12) = 6; fadeOutStart = 6 - 2/2 = 5.
        expect(fadeGain.gain.setValueAtTime).toHaveBeenCalledWith(1, 5);
        expect(fadeGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, 6);
    });

    it('applies a micro fade-out when there is no explicit fade-out (fadeOutBeats === 0)', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([makeAudioClip({ fadeOutBeats: 0 })] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        const ctx = vi.mocked(getAudioContext).mock.results[0]!.value;
        const fadeGain = ctx.createGain.mock.results[0]!.value;
        // iterEndTime = effectiveStart(4) + playDuration(2) = 6; micro fade start 6-0.003.
        expect(fadeGain.gain.setValueAtTime).toHaveBeenCalledWith(1, 6 - 0.003);
        expect(fadeGain.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, 6);
    });

    it('reuses a pooled GainNode instead of creating a new one on the next schedule', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([makeAudioClip()] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);
        // Simulate the source ending → onended returns the fadeGain to the pool.
        const onended = fakeSource.onended;
        expect(onended).not.toBeNull();
        onended!();

        const before = vi.mocked(getAudioContext).mock.results[0]!.value.createGain.mock.calls.length;
        // New schedule tick: the pooled node is popped, so no new createGain for fadeGain.
        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);
        const after = vi.mocked(getAudioContext).mock.results[0]!.value.createGain.mock.calls.length;
        // Only the env/fade gains created fresh this tick; the pooled fade is reused.
        expect(after).toBeGreaterThanOrEqual(before);
    });

    it('releases the envelope gain node when the source ends', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        vi.mocked(getGainEnvelopeSeries).mockReturnValue([{ beatOffset: 0, gainDb: 3 }]);
        mockResolveClips.mockReturnValue([makeAudioClip()] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);
        const onended = fakeSource.onended;
        expect(onended).not.toBeNull();
        // Invoking onended must not throw (env gain disconnect path).
        expect(() => onended!()).not.toThrow();
    });

    it('accounts for PDC compensation when computing the iteration start time', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([makeAudioClip()] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };
        vi.mocked(getCompensationDelay).mockReturnValue(0.05);

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        // iterStartTime = currentTime(0) + 8/2 + compensation(0.05) = 4.05.
        expect(fakeSource.start.mock.calls[0]![0]).toBeCloseTo(4.05, 6);
    });

    // The mid-buffer continuation must never reach past the window.
    //
    // A loop wrap re-anchors the window at loopStart while the beat→time anchor
    // carries the wrapped playhead (loopStart + overshoot on the late wrap, a
    // negative-phase beat before loopStart on the scheduled seam). A clip
    // spanning loopStart therefore maps its head deep into the past, and the
    // `soundStartTime < now` branch would answer that with a mid-buffer start at
    // content `accumulatedPosition − D` — material from before the loop when
    // the compensation outruns the overshoot. The continuation may only start
    // from content at or after the window's own first beat; content before it
    // is skipped by starting at the instant the window's first beat is due
    // instead.

    // Clip spanning beats 0–16, accumulatedPosition 4.25 (loopStart 4, overshoot
    // 0.25), compensation 0.25 s at 120 BPM, getCurrentTime() = 10.
    it('starts the window at the loop start instead of pre-loop content when the compensation outruns the overshoot', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([
            makeAudioClip({ startBeat: 0, endBeat: 16, regionStartBeat: 0, regionEndBeat: 16 }),
        ] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };
        vi.mocked(getCompensationDelay).mockReturnValue(0.25);
        vi.mocked(getCurrentTime).mockReturnValue(10);

        scheduleAudioClips(4, 16, 4.25, new Set(), new Set(), [], defaultTransportState);

        // Unfixed, this is start(10, 1.875, …) — buffer content at beat 3.75,
        // before a loop starting at beat 4. The window's first beat (4) is due
        // at 10 + secondsBetweenBeats(4.25 → 4) + 0.25 = 10.125, holding beat
        // 4's content (2 s into the buffer at 120 BPM).
        const [when, offset, duration] = fakeSource.start.mock.calls[0]!;
        expect(when).toBeCloseTo(10.125, 9);
        expect(offset).toBeCloseTo(2, 9);
        // The source still ends where the iteration ends (16.125); starting
        // later shortens the sound, it never moves the tail.
        expect(duration).toBeCloseTo(6, 9);
        expect(when + duration).toBeCloseTo(16.125, 9);
    });

    it('starts the window at the loop start for the scheduled seam, whose anchor sits before it', () => {
        // The seam tick's incoming-pass emission: accumulatedPosition is the
        // negative-phase beat the incoming pass will have been at at `now`
        // (3.8, a fifth of a second before loopStart 4), and the window opens
        // at loopStart. Same clip spanning beats 0–16.
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([
            makeAudioClip({ startBeat: 0, endBeat: 16, regionStartBeat: 0, regionEndBeat: 16 }),
        ] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };
        vi.mocked(getCompensationDelay).mockReturnValue(0.25);
        vi.mocked(getCurrentTime).mockReturnValue(10);

        // The seam emission always runs with the loop region live; the floor's
        // wrap anchor reads loopStart to recognise the handover window.
        scheduleAudioClips(4, 12, 3.8, new Set(), new Set(), [], {
            ...defaultTransportState,
            isLooping: true,
            loopStart: 4,
            loopEnd: 12,
        });

        // iterStartTime = 10 − 1.9 + 0.25 = 8.35, deep in the past. The window's
        // first beat is due at 10 + 0.1 + 0.25 = 10.35 — the seam instant plus
        // the compensation — with beat 4's content. Unfixed, this is
        // start(10, 1.65, …): content at beat 3.3, before the loop.
        const [when, offset, duration] = fakeSource.start.mock.calls[0]!;
        expect(when).toBeCloseTo(10.35, 9);
        expect(offset).toBeCloseTo(2, 9);
        expect(duration).toBeCloseTo(6, 9);
    });

    // The floor names a boundary the playhead stands at or behind (a wrap
    // handover or a landing). A steady-state window opens one look-ahead AHEAD
    // of the playhead, and flooring to it would hold a fresh mid-pass join
    // silent for look-ahead + compensation while skipping the material in
    // between. A late join (unmute, clip unmute, collab arrival) must start now
    // with due content.
    it('starts a late join at now with due content instead of flooring it to the steady-state window ahead of the playhead', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([
            makeAudioClip({ startBeat: 0, endBeat: 16, regionStartBeat: 0, regionEndBeat: 16 }),
        ] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };
        vi.mocked(getCompensationDelay).mockReturnValue(0.25);
        vi.mocked(getCurrentTime).mockReturnValue(10);

        // Steady-state emission: the window [7.9, 8] opens one look-ahead ahead
        // of the playhead at 6, and the clip spanning it is scheduled for the
        // first time mid-pass.
        scheduleAudioClips(7.9, 8, 6, new Set(), new Set(), [], defaultTransportState);

        // Unfixed, the floor binds: the window's first beat is due at
        // 10 + seconds(6 → 7.9) + 0.25 = 11.2, so the join sat silent for 1.2 s
        // and skipped everything up to beat 7.9. The mid-buffer continuation is
        // the correct join: start now at the content that is due — beat 5.5,
        // the beat the compensated chain is consuming (2.75 s into the buffer).
        const [when, offset, duration] = fakeSource.start.mock.calls[0]!;
        expect(when).toBeCloseTo(10, 9);
        expect(offset).toBeCloseTo(2.75, 9);
        expect(duration).toBeCloseTo(5.25, 9);
    });

    // The handover ticks between the scheduled seam and its instant emit with
    // fromBeat = wrappedUpTo: AHEAD of the negative-phase playhead and not
    // equal to loopStart, so neither of the two wrap clauses above floored
    // them. A clip that first becomes schedulable there (a decode finishing, an
    // unmute mid-handover) would join at `now` with pre-loop content. While the
    // playhead itself sits in the wrap handover — below loopStart while a seam
    // is pending — the join floors to the window start.
    it('floors a join first scheduled on a handover tick instead of starting pre-loop content at now', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([
            makeAudioClip({ startBeat: 0, endBeat: 16, regionStartBeat: 0, regionEndBeat: 16 }),
        ] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };
        vi.mocked(getCompensationDelay).mockReturnValue(0.25);
        vi.mocked(getCurrentTime).mockReturnValue(10);
        // The handover state startPlayheadScheduler holds between the scheduled
        // seam and its instant: the wrap record and the pending seam whose
        // instant (10.1) is still ahead of the clock (10).
        schedulerSession.pendingSeam = {
            seamAudioTime: 10.1,
            destinationBeat: 4,
            endBeat: 12,
            anchorAudioTime: 9.9,
            anchorPosition: 11.8,
        };
        schedulerSession.lastLoopSeamAudioTime = 10.1;

        // A handover tick's emission: the window opens at the incoming pass's
        // high-water mark (4.05, where the seam tick's incoming window ended),
        // while the playhead is still negative-phase at 3.9 — below loopStart 4.
        scheduleAudioClips(4.05, 4.1, 3.9, new Set(), new Set(), [], {
            ...defaultTransportState,
            isLooping: true,
            loopStart: 4,
            loopEnd: 12,
        });

        // Unfixed, the unfloored join starts at now with buffer content at
        // 1.7 s = beat 3.4 — before the loop. Floored, the earliest content is
        // the window's first beat: due at 10 + seconds(3.9 → 4.05) + 0.25 =
        // 10.325, carrying beat 4.05's content (2.025 s into the buffer).
        const [when, offset] = fakeSource.start.mock.calls[0]!;
        expect(when).toBeCloseTo(10.325, 9);
        expect(offset).toBeCloseTo(2.025, 9);
    });

    it('carries its track compensation on the source so a wrap fence can spare its tail', () => {
        const fakeSource = makeFakeSource();
        mockCreateBufferSource.mockReturnValue(fakeSource as unknown as AudioBufferSourceNode);
        mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
        mockResolveClips.mockReturnValue([makeAudioClip()] as never);
        trackStoreState.value = { tracks: [makeAudioTrack([])] };
        vi.mocked(getCompensationDelay).mockReturnValue(0.25);

        scheduleAudioClips(0, 16, 0, new Set(), new Set(), [], defaultTransportState);

        // The loop-end material a compensated source carries is still due for
        // `compensationSeconds` past the seam; the fence reads the figure off
        // the source (schedulerSession's stopActiveSources).
        expect((fakeSource as { compensationSeconds?: number }).compensationSeconds).toBe(0.25);
    });

    describe('a retired programme key re-emits the changed clip programme', () => {
        function endFirstSource(source: ReturnType<typeof makeFakeSource>): void {
            expect(source.start).toHaveBeenCalledTimes(1);
            source.onended?.();
        }

        it('re-emits in the next steady window with the new gain after only clip gain changed', () => {
            withGainLedger((ledger) => {
                const first = makeFakeSource();
                const second = makeFakeSource();
                mockCreateBufferSource.mockReturnValue(first as unknown as AudioBufferSourceNode);
                mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
                mockResolveClips.mockReturnValue([makeAudioClip()] as never);
                trackStoreState.value = { tracks: [makeAudioTrack([])] };

                const scheduled = new Set<string>();
                const active: AudioBufferSourceNode[] = [];
                vi.mocked(getCurrentTime).mockReturnValue(4);
                ledger.context.currentTime = 4;
                scheduleAudioClips(8, 8.2, 8, scheduled, new Set(), active, defaultTransportState);
                endFirstSource(first);
                expect(active).toEqual([]);

                mockResolveClips.mockReturnValue([makeAudioClip({ gain: 0.5 })] as never);
                vi.mocked(getCurrentTime).mockReturnValue(4.2);
                ledger.context.currentTime = 4.2;
                mockCreateBufferSource.mockReturnValue(second as unknown as AudioBufferSourceNode);
                scheduleAudioClips(8.6, 8.8, 8.4, scheduled, new Set(), active, defaultTransportState);

                expect(second.start).toHaveBeenCalledTimes(1);
                const [when, offset, duration] = second.start.mock.calls[0]!;
                expect(when).toBeCloseTo(4.2, 9);
                expect(offset).toBeCloseTo(0.2, 9);
                expect(duration).toBeCloseTo(1.8, 9);
                expect(ledger.nodes[0]!.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0.5, 4.203);
            });
        });

        it('re-emits in the next steady window when only fadeInBeats changed', () => {
            withGainLedger((ledger) => {
                const first = makeFakeSource();
                const second = makeFakeSource();
                mockCreateBufferSource.mockReturnValue(first as unknown as AudioBufferSourceNode);
                mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
                mockResolveClips.mockReturnValue([makeAudioClip()] as never);
                trackStoreState.value = { tracks: [makeAudioTrack([])] };

                const scheduled = new Set<string>();
                const active: AudioBufferSourceNode[] = [];
                vi.mocked(getCurrentTime).mockReturnValue(4);
                ledger.context.currentTime = 4;
                scheduleAudioClips(8, 8.2, 8, scheduled, new Set(), active, defaultTransportState);
                endFirstSource(first);
                expect(active).toEqual([]);

                mockResolveClips.mockReturnValue([makeAudioClip({ fadeInBeats: 2 })] as never);
                vi.mocked(getCurrentTime).mockReturnValue(4.2);
                ledger.context.currentTime = 4.2;
                mockCreateBufferSource.mockReturnValue(second as unknown as AudioBufferSourceNode);
                scheduleAudioClips(8.6, 8.8, 8.4, scheduled, new Set(), active, defaultTransportState);

                expect(second.start).toHaveBeenCalledTimes(1);
                const [when, offset, duration] = second.start.mock.calls[0]!;
                expect(when).toBeCloseTo(4.2, 9);
                expect(offset).toBeCloseTo(0.2, 9);
                expect(duration).toBeCloseTo(1.8, 9);
                expect(ledger.nodes[0]!.gain.setValueAtTime).toHaveBeenCalledWith(expect.closeTo(0.2, 9), 4.2);
                expect(ledger.nodes[0]!.gain.linearRampToValueAtTime).toHaveBeenCalledWith(1, 5);
            });
        });

        it('re-emits in the next steady window when only fadeOutBeats changed', () => {
            withGainLedger((ledger) => {
                const first = makeFakeSource();
                const second = makeFakeSource();
                mockCreateBufferSource.mockReturnValue(first as unknown as AudioBufferSourceNode);
                mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
                mockResolveClips.mockReturnValue([makeAudioClip()] as never);
                trackStoreState.value = { tracks: [makeAudioTrack([])] };

                const scheduled = new Set<string>();
                const active: AudioBufferSourceNode[] = [];
                vi.mocked(getCurrentTime).mockReturnValue(4);
                ledger.context.currentTime = 4;
                scheduleAudioClips(8, 8.2, 8, scheduled, new Set(), active, defaultTransportState);
                endFirstSource(first);
                expect(active).toEqual([]);

                mockResolveClips.mockReturnValue([makeAudioClip({ fadeOutBeats: 2 })] as never);
                vi.mocked(getCurrentTime).mockReturnValue(4.2);
                ledger.context.currentTime = 4.2;
                mockCreateBufferSource.mockReturnValue(second as unknown as AudioBufferSourceNode);
                scheduleAudioClips(8.6, 8.8, 8.4, scheduled, new Set(), active, defaultTransportState);

                expect(second.start).toHaveBeenCalledTimes(1);
                const [when, offset, duration] = second.start.mock.calls[0]!;
                expect(when).toBeCloseTo(4.2, 9);
                expect(offset).toBeCloseTo(0.2, 9);
                expect(duration).toBeCloseTo(1.8, 9);
                expect(ledger.nodes[0]!.gain.setValueAtTime).toHaveBeenCalledWith(1, 5);
                expect(ledger.nodes[0]!.gain.linearRampToValueAtTime).toHaveBeenCalledWith(0, 6);
            });
        });

        it.each([
            { field: 'skipMicroFadeIn', before: {}, after: { skipMicroFadeIn: true } },
            { field: 'skipMicroFadeOut', before: {}, after: { skipMicroFadeOut: true } },
            {
                field: 'fadeInStartGain',
                before: { fadeInBeats: 0.5 },
                after: { fadeInBeats: 0.5, fadeInStartGain: 0.25 },
            },
            {
                field: 'fadeInEndGain',
                before: { fadeInBeats: 0.5 },
                after: { fadeInBeats: 0.5, fadeInEndGain: 0.5 },
            },
            {
                field: 'fadeOutStartGain',
                before: { fadeOutBeats: 0.5 },
                after: { fadeOutBeats: 0.5, fadeOutStartGain: 0.5 },
            },
            {
                field: 'fadeOutEndGain',
                before: { fadeOutBeats: 0.5 },
                after: { fadeOutBeats: 0.5, fadeOutEndGain: 0.25 },
            },
        ])('re-emits at the playhead when only the $field micro-fade field changed', ({ before, after }) => {
            withGainLedger((ledger) => {
                const first = makeFakeSource();
                const second = makeFakeSource();
                mockCreateBufferSource.mockReturnValue(first as unknown as AudioBufferSourceNode);
                mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
                mockResolveClips.mockReturnValue([makeAudioClip({ startBeat: 8, endBeat: 9.05, ...before })] as never);
                trackStoreState.value = { tracks: [makeAudioTrack([])] };

                const scheduled = new Set<string>();
                const active: AudioBufferSourceNode[] = [];
                vi.mocked(getCurrentTime).mockReturnValue(4);
                ledger.context.currentTime = 4;
                scheduleAudioClips(8, 8.2, 8, scheduled, new Set(), active, defaultTransportState);
                endFirstSource(first);
                expect(active).toEqual([]);

                mockResolveClips.mockReturnValue([makeAudioClip({ startBeat: 8, endBeat: 9.05, ...after })] as never);
                vi.mocked(getCurrentTime).mockReturnValue(4.45);
                ledger.context.currentTime = 4.45;
                mockCreateBufferSource.mockReturnValue(second as unknown as AudioBufferSourceNode);
                scheduleAudioClips(9.1, 9.3, 8.9, scheduled, new Set(), active, defaultTransportState);

                expect(second.start).toHaveBeenCalledTimes(1);
                const [when, offset, duration] = second.start.mock.calls[0]!;
                expect(when).toBeCloseTo(4.45, 9);
                expect(offset).toBeCloseTo(0.45, 9);
                expect(duration).toBeCloseTo(0.075, 9);
                const firstTag = (first as unknown as ScheduledPartSource).scheduledPart!;
                const secondTag = (second as unknown as ScheduledPartSource).scheduledPart!;
                expect(secondTag.partKey).not.toBe(firstTag.partKey);
                expect(secondTag.scheduledKey).not.toBe(firstTag.scheduledKey);
                expect((second as unknown as ScheduledPartSource).scheduledAudioKey).not.toBe(
                    (first as unknown as ScheduledPartSource).scheduledAudioKey
                );
            });
        });

        it('re-emits in the next steady window when only an envelope was added after the source ended', () => {
            withGainLedger((ledger) => {
                const first = makeFakeSource();
                const second = makeFakeSource();
                mockCreateBufferSource.mockReturnValue(first as unknown as AudioBufferSourceNode);
                mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
                mockResolveClips.mockReturnValue([makeAudioClip()] as never);
                trackStoreState.value = { tracks: [makeAudioTrack([])] };

                const scheduled = new Set<string>();
                const active: AudioBufferSourceNode[] = [];
                vi.mocked(getCurrentTime).mockReturnValue(4);
                ledger.context.currentTime = 4;
                scheduleAudioClips(8, 8.2, 8, scheduled, new Set(), active, defaultTransportState);
                endFirstSource(first);
                expect(active).toEqual([]);

                (gainEnvelopeStore as { value: unknown }).value = {
                    envelopes: {
                        'clip-1': {
                            clipId: 'clip-1',
                            enabled: true,
                            points: [
                                { id: 'point-a', beatOffset: 0, gainDb: -12 },
                                { id: 'point-b', beatOffset: 4, gainDb: 0 },
                            ],
                        },
                    },
                };
                vi.mocked(getGainEnvelopeSeries).mockReturnValue([
                    { beatOffset: 0, gainDb: -12 },
                    { beatOffset: 4, gainDb: 0 },
                ]);
                vi.mocked(getCurrentTime).mockReturnValue(4.2);
                ledger.context.currentTime = 4.2;
                mockCreateBufferSource.mockReturnValue(second as unknown as AudioBufferSourceNode);
                scheduleAudioClips(8.6, 8.8, 8.4, scheduled, new Set(), active, defaultTransportState);

                expect(second.start).toHaveBeenCalledTimes(1);
                const [when, offset, duration] = second.start.mock.calls[0]!;
                expect(when).toBeCloseTo(4.2, 9);
                expect(offset).toBeCloseTo(0.2, 9);
                expect(duration).toBeCloseTo(1.8, 9);
                const firstTag = (first as unknown as ScheduledPartSource).scheduledPart!;
                const secondTag = (second as unknown as ScheduledPartSource).scheduledPart!;
                expect(secondTag.partKey).not.toBe(firstTag.partKey);
                expect(secondTag.scheduledKey).not.toBe(firstTag.scheduledKey);
                expect(ledger.nodes).toHaveLength(2);
                expect(ledger.nodes[1]!.gain.setValueAtTime).toHaveBeenCalledWith(
                    expect.closeTo(10 ** (-10.8 / 20), 9),
                    4.2
                );
                expect(ledger.nodes[1]!.gain.exponentialRampToValueAtTime).toHaveBeenCalledWith(1, 6);
            });
        });

        it('re-emits in the next steady window when only the envelope enabled flag changed', () => {
            withGainLedger((ledger) => {
                const first = makeFakeSource();
                const second = makeFakeSource();
                mockCreateBufferSource.mockReturnValue(first as unknown as AudioBufferSourceNode);
                mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
                mockResolveClips.mockReturnValue([makeAudioClip()] as never);
                trackStoreState.value = { tracks: [makeAudioTrack([])] };
                const envelope = (enabled: boolean) => ({
                    envelopes: {
                        'clip-1': {
                            clipId: 'clip-1',
                            enabled,
                            points: [
                                { id: 'point-a', beatOffset: 0, gainDb: -12 },
                                { id: 'point-b', beatOffset: 4, gainDb: 0 },
                            ],
                        },
                    },
                });
                (gainEnvelopeStore as { value: unknown }).value = envelope(true);
                vi.mocked(getGainEnvelopeSeries).mockReturnValue([
                    { beatOffset: 0, gainDb: -12 },
                    { beatOffset: 4, gainDb: 0 },
                ]);

                const scheduled = new Set<string>();
                const active: AudioBufferSourceNode[] = [];
                vi.mocked(getCurrentTime).mockReturnValue(4);
                ledger.context.currentTime = 4;
                scheduleAudioClips(8, 8.2, 8, scheduled, new Set(), active, defaultTransportState);
                endFirstSource(first);
                expect(active).toEqual([]);

                (gainEnvelopeStore as { value: unknown }).value = envelope(false);
                vi.mocked(getGainEnvelopeSeries).mockReturnValue(undefined);
                vi.mocked(getCurrentTime).mockReturnValue(4.2);
                ledger.context.currentTime = 4.2;
                mockCreateBufferSource.mockReturnValue(second as unknown as AudioBufferSourceNode);
                scheduleAudioClips(8.6, 8.8, 8.4, scheduled, new Set(), active, defaultTransportState);

                expect(second.start).toHaveBeenCalledTimes(1);
                const [when, offset, duration] = second.start.mock.calls[0]!;
                expect(when).toBeCloseTo(4.2, 9);
                expect(offset).toBeCloseTo(0.2, 9);
                expect(duration).toBeCloseTo(1.8, 9);
                const firstTag = (first as unknown as ScheduledPartSource).scheduledPart!;
                const secondTag = (second as unknown as ScheduledPartSource).scheduledPart!;
                expect(secondTag.partKey).not.toBe(firstTag.partKey);
                expect(secondTag.scheduledKey).not.toBe(firstTag.scheduledKey);
            });
        });

        it('re-emits in the next steady window when only an envelope point changed', () => {
            withGainLedger((ledger) => {
                const first = makeFakeSource();
                const second = makeFakeSource();
                mockCreateBufferSource.mockReturnValue(first as unknown as AudioBufferSourceNode);
                mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
                mockResolveClips.mockReturnValue([makeAudioClip()] as never);
                trackStoreState.value = { tracks: [makeAudioTrack([])] };
                const envelope = (gainDb: number) => ({
                    envelopes: {
                        'clip-1': {
                            clipId: 'clip-1',
                            enabled: true,
                            points: [
                                { id: 'point-a', beatOffset: 0, gainDb },
                                { id: 'point-b', beatOffset: 4, gainDb: 0 },
                            ],
                        },
                    },
                });
                (gainEnvelopeStore as { value: unknown }).value = envelope(-12);
                vi.mocked(getGainEnvelopeSeries).mockReturnValue([
                    { beatOffset: 0, gainDb: -12 },
                    { beatOffset: 4, gainDb: 0 },
                ]);

                const scheduled = new Set<string>();
                const active: AudioBufferSourceNode[] = [];
                vi.mocked(getCurrentTime).mockReturnValue(4);
                ledger.context.currentTime = 4;
                scheduleAudioClips(8, 8.2, 8, scheduled, new Set(), active, defaultTransportState);
                endFirstSource(first);
                expect(active).toEqual([]);

                (gainEnvelopeStore as { value: unknown }).value = envelope(-6);
                vi.mocked(getGainEnvelopeSeries).mockReturnValue([
                    { beatOffset: 0, gainDb: -6 },
                    { beatOffset: 4, gainDb: 0 },
                ]);
                vi.mocked(getCurrentTime).mockReturnValue(4.2);
                ledger.context.currentTime = 4.2;
                mockCreateBufferSource.mockReturnValue(second as unknown as AudioBufferSourceNode);
                scheduleAudioClips(8.6, 8.8, 8.4, scheduled, new Set(), active, defaultTransportState);

                expect(second.start).toHaveBeenCalledTimes(1);
                const [when, offset, duration] = second.start.mock.calls[0]!;
                expect(when).toBeCloseTo(4.2, 9);
                expect(offset).toBeCloseTo(0.2, 9);
                expect(duration).toBeCloseTo(1.8, 9);
                const firstTag = (first as unknown as ScheduledPartSource).scheduledPart!;
                const secondTag = (second as unknown as ScheduledPartSource).scheduledPart!;
                expect(secondTag.partKey).not.toBe(firstTag.partKey);
                expect(secondTag.scheduledKey).not.toBe(firstTag.scheduledKey);
                const held = ledger.nodes
                    .flatMap((node) => node.gain.setValueAtTime.mock.calls)
                    .some(([gain, time]) => time === 4.2 && Math.abs(gain - 10 ** (-5.4 / 20)) < 1e-9);
                expect(held).toBe(true);
            });
        });

        it('re-emits in the next steady window when only an envelope point beatOffset changed', () => {
            withGainLedger((ledger) => {
                const first = makeFakeSource();
                const second = makeFakeSource();
                mockCreateBufferSource.mockReturnValue(first as unknown as AudioBufferSourceNode);
                mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
                mockResolveClips.mockReturnValue([makeAudioClip()] as never);
                trackStoreState.value = { tracks: [makeAudioTrack([])] };
                const envelope = (offset: number) => ({
                    envelopes: {
                        'clip-1': {
                            clipId: 'clip-1',
                            enabled: true,
                            points: [
                                { id: 'point-a', beatOffset: 0, gainDb: -12 },
                                { id: 'point-b', beatOffset: offset, gainDb: 0 },
                            ],
                        },
                    },
                });
                (gainEnvelopeStore as { value: unknown }).value = envelope(4);
                vi.mocked(getGainEnvelopeSeries).mockReturnValue([
                    { beatOffset: 0, gainDb: -12 },
                    { beatOffset: 4, gainDb: 0 },
                ]);

                const scheduled = new Set<string>();
                const active: AudioBufferSourceNode[] = [];
                vi.mocked(getCurrentTime).mockReturnValue(4);
                ledger.context.currentTime = 4;
                scheduleAudioClips(8, 8.2, 8, scheduled, new Set(), active, defaultTransportState);
                endFirstSource(first);
                expect(active).toEqual([]);

                (gainEnvelopeStore as { value: unknown }).value = envelope(3);
                vi.mocked(getGainEnvelopeSeries).mockReturnValue([
                    { beatOffset: 0, gainDb: -12 },
                    { beatOffset: 3, gainDb: 0 },
                ]);
                vi.mocked(getCurrentTime).mockReturnValue(4.2);
                ledger.context.currentTime = 4.2;
                mockCreateBufferSource.mockReturnValue(second as unknown as AudioBufferSourceNode);
                scheduleAudioClips(8.6, 8.8, 8.4, scheduled, new Set(), active, defaultTransportState);

                expect(second.start).toHaveBeenCalledTimes(1);
                const [when, offset, duration] = second.start.mock.calls[0]!;
                expect(when).toBeCloseTo(4.2, 9);
                expect(offset).toBeCloseTo(0.2, 9);
                expect(duration).toBeCloseTo(1.8, 9);
                const firstTag = (first as unknown as ScheduledPartSource).scheduledPart!;
                const secondTag = (second as unknown as ScheduledPartSource).scheduledPart!;
                expect(secondTag.partKey).not.toBe(firstTag.partKey);
                expect(secondTag.scheduledKey).not.toBe(firstTag.scheduledKey);
                const rampedAtNewOffset = ledger.nodes.some((node) =>
                    node.gain.exponentialRampToValueAtTime.mock.calls.some(
                        ([gain, time]) => gain === 1 && Math.abs(time - 5.5) < 1e-9
                    )
                );
                expect(rampedAtNewOffset).toBe(true);
                const held = ledger.nodes
                    .flatMap((node) => node.gain.setValueAtTime.mock.calls)
                    .some(([gain, time]) => time === 4.2 && Math.abs(gain - 10 ** (-10.4 / 20)) < 1e-9);
                expect(held).toBe(true);
            });
        });

        it('keeps an unchanged enabled envelope scheduled across a steady pass after its source ended', () => {
            const first = makeFakeSource();
            mockCreateBufferSource.mockReturnValue(first as unknown as AudioBufferSourceNode);
            mockGetCachedAudioBuffer.mockReturnValue({ duration: 100 } as AudioBuffer);
            mockResolveClips.mockReturnValue([makeAudioClip()] as never);
            trackStoreState.value = { tracks: [makeAudioTrack([])] };
            (gainEnvelopeStore as { value: unknown }).value = {
                envelopes: {
                    'clip-1': {
                        clipId: 'clip-1',
                        enabled: true,
                        points: [
                            { id: 'point-a', beatOffset: 0, gainDb: -12 },
                            { id: 'point-b', beatOffset: 4, gainDb: 0 },
                        ],
                    },
                },
            };
            vi.mocked(getGainEnvelopeSeries).mockReturnValue([
                { beatOffset: 0, gainDb: -12 },
                { beatOffset: 4, gainDb: 0 },
            ]);

            const scheduled = new Set<string>();
            const active: AudioBufferSourceNode[] = [];
            vi.mocked(getCurrentTime).mockReturnValue(4);
            scheduleAudioClips(8, 8.2, 8, scheduled, new Set(), active, defaultTransportState);
            const tag = (first as unknown as ScheduledPartSource).scheduledPart!;
            const scheduledKey = (first as unknown as ScheduledPartSource).scheduledAudioKey!;
            expect(scheduled.has(scheduledKey)).toBe(true);
            expect(scheduledAudioPartKeys.scheduledPartMetadataCount(scheduled)).toBe(1);
            first.onended?.();
            expect(active).toEqual([]);
            mockCreateBufferSource.mockClear();

            vi.mocked(getCurrentTime).mockReturnValue(4.2);
            scheduleAudioClips(8.6, 8.8, 8.4, scheduled, new Set(), active, defaultTransportState);

            expect(mockCreateBufferSource).not.toHaveBeenCalled();
            expect(scheduled.has(scheduledKey)).toBe(true);
            expect(scheduledAudioPartKeys.scheduledPartMetadataCount(scheduled)).toBe(1);
            expect((first as unknown as ScheduledPartSource).scheduledPart!.partKey).toBe(tag.partKey);
        });
    });

    describe('a scheduled audio part key pins every programme input', () => {
        const keyFor = (overrides: Record<string, unknown>): string =>
            scheduledAudioPartKeys.audioPartKey(makeAudioClip(overrides) as ResolvedAudioPart, 'buf-1');

        it.each([
            { field: 'startBeat', before: {}, after: { startBeat: 8.2 } },
            { field: 'endBeat', before: {}, after: { endBeat: 11.5 } },
            { field: 'audioOffsetSeconds', before: { audioOffsetSeconds: 0 }, after: { audioOffsetSeconds: 1 } },
            { field: 'audioOffsetBeats', before: {}, after: { audioOffsetBeats: 2 } },
            { field: 'audioUnwrappedOffsetSeconds', before: {}, after: { audioUnwrappedOffsetSeconds: 0.5 } },
            { field: 'audioLoopStartSeconds', before: {}, after: { audioLoopStartSeconds: 0.25 } },
            { field: 'audioLoopPassEntrySeconds', before: {}, after: { audioLoopPassEntrySeconds: 0.25 } },
            { field: 'audioLoopPassOriginBeat', before: {}, after: { audioLoopPassOriginBeat: 7 } },
            { field: 'loopEnabled', before: {}, after: { loopEnabled: true } },
            { field: 'loopLength', before: {}, after: { loopLength: 2 } },
            { field: 'loopOriginBeat', before: {}, after: { loopOriginBeat: 9 } },
            { field: 'stretchMode', before: {}, after: { stretchMode: 'timestretch' } },
            { field: 'stretchRatio', before: {}, after: { stretchRatio: 2 } },
            { field: 'gain', before: {}, after: { gain: 0.5 } },
            { field: 'fadeInBeats', before: {}, after: { fadeInBeats: 2 } },
            { field: 'fadeOutBeats', before: {}, after: { fadeOutBeats: 2 } },
            { field: 'skipMicroFadeIn', before: {}, after: { skipMicroFadeIn: true } },
            { field: 'skipMicroFadeOut', before: {}, after: { skipMicroFadeOut: true } },
            {
                field: 'fadeInStartGain',
                before: { fadeInBeats: 0.5 },
                after: { fadeInBeats: 0.5, fadeInStartGain: 0.25 },
            },
            {
                field: 'fadeInEndGain',
                before: { fadeInBeats: 0.5 },
                after: { fadeInBeats: 0.5, fadeInEndGain: 0.5 },
            },
            {
                field: 'fadeOutStartGain',
                before: { fadeOutBeats: 0.5 },
                after: { fadeOutBeats: 0.5, fadeOutStartGain: 0.5 },
            },
            {
                field: 'fadeOutEndGain',
                before: { fadeOutBeats: 0.5 },
                after: { fadeOutBeats: 0.5, fadeOutEndGain: 0.25 },
            },
        ])('changes the programme snapshot and serialized key when $field changes', ({ before, after }) => {
            const beforePart = makeAudioClip(before) as ResolvedAudioPart;
            const afterPart = makeAudioClip(after) as ResolvedAudioPart;
            expect(scheduledAudioPartKeys.partProgramme(afterPart)).not.toEqual(
                scheduledAudioPartKeys.partProgramme(beforePart)
            );
            expect(keyFor(after)).not.toBe(keyFor(before));
        });

        it('changes the programme snapshot and serialized key for every envelope edit', () => {
            const part = makeAudioClip() as ResolvedAudioPart;
            const envelope = ({
                enabled = true,
                points = [
                    { id: 'point-a', beatOffset: 0, gainDb: -12 },
                    { id: 'point-b', beatOffset: 4, gainDb: 0 },
                ],
            }: {
                enabled?: boolean;
                points?: { id: string; beatOffset: number; gainDb: number }[];
            } = {}) => ({
                envelopes: { 'clip-1': { clipId: 'clip-1', enabled, points } },
            });
            const key = () => scheduledAudioPartKeys.audioPartKey(part, 'buf-1');
            const programme = () => scheduledAudioPartKeys.partProgramme(part);

            (gainEnvelopeStore as { value: unknown }).value = null;
            const withoutEnvelope = { key: key(), programme: programme() };
            (gainEnvelopeStore as { value: unknown }).value = envelope();
            const added = { key: key(), programme: programme() };
            expect(added.key).not.toBe(withoutEnvelope.key);
            expect(added.programme).not.toEqual(withoutEnvelope.programme);

            (gainEnvelopeStore as { value: unknown }).value = envelope({ enabled: false });
            const disabled = { key: key(), programme: programme() };
            expect(disabled.key).not.toBe(added.key);
            expect(disabled.programme).not.toEqual(added.programme);

            (gainEnvelopeStore as { value: unknown }).value = envelope({
                points: [
                    { id: 'point-a', beatOffset: 0, gainDb: -6 },
                    { id: 'point-b', beatOffset: 4, gainDb: 0 },
                ],
            });
            const changedGain = { key: key(), programme: programme() };
            expect(changedGain.key).not.toBe(added.key);
            expect(changedGain.programme).not.toEqual(added.programme);

            (gainEnvelopeStore as { value: unknown }).value = envelope({
                points: [
                    { id: 'point-a', beatOffset: 0, gainDb: -12 },
                    { id: 'point-b', beatOffset: 3, gainDb: 0 },
                ],
            });
            const changedOffset = { key: key(), programme: programme() };
            expect(changedOffset.key).not.toBe(added.key);
            expect(changedOffset.programme).not.toEqual(added.programme);
        });
    });
});
