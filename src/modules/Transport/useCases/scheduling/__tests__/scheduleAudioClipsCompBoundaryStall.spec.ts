import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
    createBufferSource,
    getAudioContext,
    getCachedAudioBuffer,
    getCompensationDelay,
} from '#/modules/AudioEngine/useCases';

import { type TransportState, defaultTransportState } from '../../../models/TransportState';
import { schedulerSession, stopActiveSources } from '../../playheadScheduler/schedulerSession';
import { disposeAudioClipScheduling } from '../disposeAudioClipScheduling';
import { scheduleAudioClips } from '../scheduleAudioClips';
import { scheduledAudioPartKeys, type ScheduledPartSource } from '../scheduledAudioPartKeys';

const trackStoreState: { value: { tracks: unknown[] } } = { value: { tracks: [] } };
const { tempoMapStore } = vi.hoisted((): { tempoMapStore: { value: { changes: unknown[] } | null } } => ({
    tempoMapStore: { value: { changes: [] } },
}));
const { audioClock, resolvedParts, gainEnvelopeReads } = vi.hoisted(() => {
    const byTrack: Record<string, unknown[]> = {};
    const gainEnvelopeReads: { count: number; value: unknown } = { count: 0, value: null };
    return {
        audioClock: { seconds: 0 },
        resolvedParts: { value: [] as unknown[], byTrack },
        gainEnvelopeReads,
    };
});
vi.mock('#/modules/Arrangement/stores', () => ({
    gainEnvelopeStore: {
        get value() {
            gainEnvelopeReads.count += 1;
            return gainEnvelopeReads.value;
        },
        set value(value: unknown) {
            gainEnvelopeReads.value = value;
        },
    },
    trackStore: {
        get value() {
            return trackStoreState.value;
        },
    },
    getGainEnvelopeSeries: vi.fn(() => undefined),
}));
vi.mock('../../../stores/tempoMapStore', () => ({ tempoMapStore }));
vi.mock('#/modules/AudioEngine/useCases', () => {
    const context = {
        get currentTime() {
            return audioClock.seconds;
        },
        createGain: () => ({
            gain: {
                value: 1,
                cancelScheduledValues: vi.fn(),
                setValueAtTime: vi.fn(),
                linearRampToValueAtTime: vi.fn(),
            },
            connect: vi.fn(),
            disconnect: vi.fn(),
        }),
    };
    return {
        ensureTrackStrip: vi.fn(() => ({ gainNode: { connect: vi.fn() } })),
        getCurrentTime: () => audioClock.seconds,
        createBufferSource: vi.fn(),
        getCachedAudioBuffer: vi.fn(),
        getAudioContext: () => context,
        getCompensationDelay: vi.fn(() => 0),
    };
});
// The comp programme is the subject's input: each case states the resolved
// parts directly, exactly as `resolveClipsWithComping` hands them over. A case
// with several tracks names each track's parts in `byTrack`.
vi.mock('#/modules/Arrangement/useCases', () => ({
    resolveClipsWithComping: (trackId: string) => resolvedParts.byTrack[trackId] ?? resolvedParts.value,
    collaborationAssetTransfer: {
        read: () => ({ isSessionActive: () => false, current: () => null }),
    },
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
vi.mock('../scheduleFrozenTrack', () => ({ scheduleFrozenTrack: vi.fn(() => false) }));
// `TempoMap` is real: with an empty map the timeline runs at the default
// 120 BPM, 2 beats a second. Every case plays from beat 8 with the clock at
// 4 s, so beat b is due at 4 + (b - 8) / 2 seconds.

type StartFn = (when: number, offset: number, duration: number) => void;

type FakeSource = {
    buffer: unknown;
    playbackRate: { value: number };
    connect: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn<StartFn>>;
    stop: ReturnType<typeof vi.fn<(when: number) => void>>;
    onended: (() => void) | null;
};

const sources: FakeSource[] = [];

function makeFakeSource(): FakeSource {
    const source: FakeSource = {
        buffer: null,
        playbackRate: { value: 1 },
        connect: vi.fn(),
        start: vi.fn<StartFn>((when, offset, duration) => {
            if (when < 0 || offset < 0 || duration < 0) {
                throw new RangeError('start() arguments must be non-negative');
            }
        }),
        stop: vi.fn<(when: number) => void>(),
        onended: null,
    };
    sources.push(source);
    return source;
}

/**
 * A resolved comp part of one clip. `audioOffsetBeats` is the part's own
 * source entry (2 beats a second of source at 120 BPM), so a part entered at
 * 6 beats reads from source second 3. Base and take entries are chosen so a
 * mid-buffer join, a boundary-exact start and a swapped take all read
 * different offsets.
 */
function compPart(
    regionStartBeat: number,
    regionEndBeat: number,
    audioOffsetBeats: number,
    overrides: Record<string, unknown> = {}
): Record<string, unknown> {
    return {
        id: 'clip-1',
        name: 'Clip 1',
        type: 'audio',
        muted: false,
        audioBufferId: 'buf-1',
        startBeat: regionStartBeat,
        endBeat: regionEndBeat,
        regionStartBeat,
        regionEndBeat,
        sourceStartBeat: regionStartBeat,
        audioOffsetBeats,
        stretchMode: 'off',
        stretchRatio: 1,
        loopEnabled: false,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        ...overrides,
    };
}

type Start = { when: number; offset: number; duration: number };

function startOf(source: FakeSource): Start {
    expect(source.start).toHaveBeenCalledTimes(1);
    const [when, offset, duration] = source.start.mock.calls[0]!;
    return { when, offset, duration };
}

/** The source started reading at `offset`, or undefined when none did. */
function sourceReading(offset: number): FakeSource | undefined {
    return sources.find((source) => Math.abs(startOf(source).offset - offset) < 1e-9);
}

function expectStart(source: FakeSource | undefined, expected: Start): void {
    expect(source, `a source reading from ${String(expected.offset)} s`).toBeDefined();
    const actual = startOf(source!);
    expect(actual.when).toBeCloseTo(expected.when, 9);
    expect(actual.offset).toBeCloseTo(expected.offset, 9);
    expect(actual.duration).toBeCloseTo(expected.duration, 9);
}

/** Cut once, one 5 ms teardown ramp after the clock, never at a later instant. */
function expectStoppedAt(source: FakeSource, seconds: number): void {
    expect(source.stop).toHaveBeenCalledTimes(1);
    expect(source.stop.mock.calls[0]![0]).toBeCloseTo(seconds, 9);
}

type Playback = { scheduled: Set<string>; active: AudioBufferSourceNode[]; transport: TransportState };

function newPlayback(transport: TransportState = defaultTransportState): Playback {
    return { scheduled: new Set(), active: [], transport };
}

function trackFixture(id: string, overrides: Record<string, unknown> = {}) {
    return {
        id,
        kind: 'audio',
        muted: false,
        sends: [],
        clips: [],
        freezeState: { status: 'active', frozenBufferId: null },
        ...overrides,
    };
}

/** One scheduler pass with the playhead on `playheadBeat` and the clock where that beat is due. */
function runWindow(playback: Playback, fromBeat: number, toBeat: number, playheadBeat: number, clockSeconds?: number) {
    audioClock.seconds = clockSeconds ?? 4 + (playheadBeat - 8) / 2;
    scheduleAudioClips(
        fromBeat,
        toBeat,
        playheadBeat,
        playback.scheduled,
        new Set(),
        playback.active,
        playback.transport
    );
}

describe('scheduleAudioClips — comp parts', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        sources.length = 0;
        audioClock.seconds = 0;
        schedulerSession.pendingSeam = null;
        schedulerSession.lastLoopSeamAudioTime = null;
        vi.mocked(getCompensationDelay).mockReturnValue(0);
        tempoMapStore.value = { changes: [] };
        disposeAudioClipScheduling();
        resolvedParts.byTrack = {};
        resolvedParts.value = [];
        gainEnvelopeReads.count = 0;
        gainEnvelopeReads.value = null;
        vi.mocked(createBufferSource).mockImplementation(() => makeFakeSource() as unknown as AudioBufferSourceNode);
        const buffer = { duration: 20 } as AudioBuffer;
        vi.mocked(getCachedAudioBuffer).mockImplementation(({ bufferId }) => (bufferId === 'buf-1' ? buffer : null));
        trackStoreState.value = {
            tracks: [
                {
                    id: 'track-1',
                    kind: 'audio',
                    muted: false,
                    sends: [],
                    clips: [],
                    freezeState: { status: 'active', frozenBufferId: null },
                },
            ],
        };
    });

    describe('scheduled audio follows comp edits during playback', () => {
        it('cuts the superseded source and joins the new base part when a comp is drawn over a sounding clip', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0)];
            runWindow(playback, 8, 8.2, 8);
            const whole = sources[0]!;
            expectStart(whole, { when: 4, offset: 0, duration: 2 });

            resolvedParts.value = [compPart(8, 10, 0), compPart(10, 12, 6)];
            runWindow(playback, 8.2, 8.4, 8.2);

            expectStoppedAt(whole, 4.105);
            expect(playback.active).not.toContain(whole);
            expectStart(sourceReading(0.1), { when: 4.1, offset: 0.1, duration: 0.9 });
        });

        it('hears a different take swapped in over the same region of the same clip', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 6)];
            runWindow(playback, 8, 8.2, 8);
            const firstTake = sources[0]!;
            expectStart(firstTake, { when: 4, offset: 3, duration: 2 });

            resolvedParts.value = [compPart(8, 12, 10)];
            runWindow(playback, 8.2, 8.4, 8.2);

            expectStoppedAt(firstTake, 4.105);
            expectStart(sourceReading(5.1), { when: 4.1, offset: 5.1, duration: 1.9 });
        });

        it('cuts a sounding part the user mutes', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0)];
            runWindow(playback, 8, 8.2, 8);

            resolvedParts.value = [compPart(8, 12, 0, { muted: true })];
            runWindow(playback, 8.2, 8.4, 8.2);

            expect(sources).toHaveLength(1);
            expectStoppedAt(sources[0]!, 4.105);
            expect(playback.active).toEqual([]);
        });

        it('leaves every source alone across passes where nothing changed', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 10, 0), compPart(10, 12, 6)];
            for (let beat = 8; beat < 12.2; beat += 0.2) {
                runWindow(playback, beat, beat + 0.2, beat);
            }

            expect(sources).toHaveLength(2);
            for (const source of sources) {
                expect(source.start).toHaveBeenCalledTimes(1);
                expect(source.stop).not.toHaveBeenCalled();
            }
        });
    });

    describe('a comp boundary inside a clip survives a main-thread stall', () => {
        it('starts the take after the boundary at its exact audio time and entry when the next window is stalled past it', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 10, 0), compPart(10, 12, 6)];
            // The first window reaches only the base part (one 0.1 s
            // look-ahead is 0.2 beats).
            runWindow(playback, 8, 8.2, 8);
            // A 1.08 s stall: the clock passes the boundary instant (5 s)
            // before the next window runs, opened at the playhead.
            runWindow(playback, 10.16, 10.36, 10.16);

            expectStart(sourceReading(0), { when: 4, offset: 0, duration: 1 });
            const takeStarts = sources.map(startOf).filter((start) => start.offset >= 3 - 1e-9);
            expect(takeStarts).toHaveLength(1);
            expect(takeStarts[0]!.when).toBeCloseTo(5, 9);
            expect(takeStarts[0]!.offset).toBeCloseTo(3, 9);
            expect(takeStarts[0]!.duration).toBeCloseTo(1, 9);
        });

        it('places the continuing part so it starts on the exact instant the part before it ends', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 10, 0), compPart(10, 12, 6)];
            // The audio clock moves on one render quantum while each source is
            // built, so a second clock read inside the emission lands late.
            vi.mocked(createBufferSource).mockImplementation(() => {
                audioClock.seconds += 128 / 48_000;
                return makeFakeSource() as unknown as AudioBufferSourceNode;
            });
            runWindow(playback, 8, 8.2, 8);

            const base = startOf(sourceReading(0)!);
            const take = startOf(sourceReading(3)!);
            expect(take.when).toBe(base.when + base.duration);
        });

        it.each([
            ['a gap after the boundary', [compPart(8, 10, 0), compPart(10.5, 12, 7)]],
            ['a different clip after the boundary', [compPart(8, 10, 0), compPart(10, 12, 6, { id: 'clip-2' })]],
            ['a muted part after the boundary', [compPart(8, 10, 0), compPart(10, 12, 6, { muted: true })]],
            ['a part with no decoded buffer', [compPart(8, 10, 0), compPart(10, 12, 6, { audioBufferId: 'buf-2' })]],
            [
                'a part looping over several passes',
                [compPart(8, 10, 0), compPart(10, 12, 6, { loopEnabled: true, loopLength: 0.5 })],
            ],
        ])('does not schedule ahead across %s', (_name, parts) => {
            const playback = newPlayback();
            resolvedParts.value = parts;
            runWindow(playback, 8, 8.2, 8);

            expect(sources).toHaveLength(1);
            expectStart(sources[0], { when: 4, offset: 0, duration: 1 });
        });

        it('does not schedule ahead across the transport loop end', () => {
            const playback = newPlayback({ ...defaultTransportState, isLooping: true, loopStart: 0, loopEnd: 10 });
            resolvedParts.value = [compPart(8, 10, 0), compPart(10, 12, 6)];
            runWindow(playback, 8, 8.2, 8);

            expect(sources).toHaveLength(1);
            expectStart(sources[0], { when: 4, offset: 0, duration: 1 });
        });

        it('stops a part scheduled ahead on a playback teardown and schedules it once on the re-emission', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 10, 0), compPart(10, 12, 6)];
            runWindow(playback, 8, 8.2, 8);
            const take = sourceReading(3)!;

            // What a stop, seek, loop or tempo edit does to the pool.
            stopActiveSources(playback.active, getAudioContext());
            playback.scheduled.clear();

            expectStoppedAt(take, 4.005);
            runWindow(playback, 8.2, 8.4, 8.2);
            runWindow(playback, 8.4, 8.6, 8.4);
            const takeStarts = sources.filter((source) => startOf(source).offset >= 3 - 1e-9);
            expect(takeStarts).toHaveLength(2);
            expectStart(takeStarts[1], { when: 5, offset: 3, duration: 1 });
        });

        it('stops a future part scheduled ahead before it sounds when a take is swapped over it', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 10, 0), compPart(10, 12, 6)];
            runWindow(playback, 8, 8.2, 8);
            const base = sourceReading(0)!;
            const staleTake = sourceReading(3)!;
            expectStart(staleTake, { when: 5, offset: 3, duration: 1 });

            resolvedParts.value = [compPart(8, 10, 0), compPart(10, 12, 10)];
            runWindow(playback, 8.2, 8.4, 8.2);

            expect(base.stop).not.toHaveBeenCalled();
            expectStoppedAt(staleTake, 4.1);
            expect(playback.active).not.toContain(staleTake);
            expectStart(sourceReading(5), { when: 5, offset: 5, duration: 1 });
        });

        it('carries the boundary instant across a middle part that sounds nothing', () => {
            const playback = newPlayback();
            // The middle part enters at source second 25, past the 20 s buffer.
            resolvedParts.value = [compPart(8, 10, 0), compPart(10, 11, 50), compPart(11, 12, 6)];
            runWindow(playback, 8, 8.2, 8);
            runWindow(playback, 11.16, 11.36, 11.16);

            expect(sources.every((source) => startOf(source).offset < 20)).toBe(true);
            const lastPartStarts = sources.filter((source) => Math.abs(startOf(source).offset - 3) < 0.1);
            expect(lastPartStarts).toHaveLength(1);
            expectStart(lastPartStarts[0], { when: 5.5, offset: 3, duration: 0.5 });
        });

        it('carries a run of three contiguous parts through a stall past the third', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 9, 0), compPart(9, 10, 20), compPart(10, 12, 6)];
            runWindow(playback, 8, 8.2, 8);
            runWindow(playback, 10.16, 10.36, 10.16);

            expectStart(sourceReading(10), { when: 4.5, offset: 10, duration: 0.5 });
            const thirdPartStarts = sources.filter((source) => Math.abs(startOf(source).offset - 3) < 0.1);
            expect(thirdPartStarts).toHaveLength(1);
            expectStart(thirdPartStarts[0], { when: 5, offset: 3, duration: 1 });
        });
    });

    // Production windows open where the previous one ended, one look-ahead
    // past the playhead, so the playhead sits in [playhead, fromBeat) ahead of
    // every steady-state window.
    function steadyWindow(playback: Playback, playheadBeat: number): FakeSource[] {
        const before = sources.length;
        runWindow(playback, playheadBeat + 0.2, playheadBeat + 0.4, playheadBeat);
        return sources.slice(before);
    }

    describe('a cut rejoins the replacement at the playhead under the production window shape', () => {
        it('rejoins a replacement that ends before the window start', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0)];
            runWindow(playback, 8, 8.2, 8);
            const whole = sources[0]!;

            resolvedParts.value = [compPart(8, 10, 0), compPart(10, 12, 6)];
            const started = steadyWindow(playback, 9.9);

            expectStoppedAt(whole, 4.955);
            expect(started).toHaveLength(2);
            expectStart(sourceReading(0.95), { when: 4.95, offset: 0.95, duration: 0.05 });
            expectStart(sourceReading(3), { when: 5, offset: 3, duration: 1 });
            expect(steadyWindow(playback, 10.1)).toEqual([]);
        });

        it("rejoins a looping part's current pass when that pass ends before the window start", () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0, { loopEnabled: true, loopLength: 1 })];
            runWindow(playback, 9.8, 10.2, 9.8);
            expect(sources).toHaveLength(2);

            resolvedParts.value = [compPart(8, 12, 6, { loopEnabled: true, loopLength: 1 })];
            const started = steadyWindow(playback, 9.9);

            expectStoppedAt(sources[0]!, 4.955);
            expectStoppedAt(sources[1]!, 4.95);
            expect(started).toHaveLength(2);
            expectStart(started[0], { when: 4.95, offset: 3.45, duration: 0.05 });
            expectStart(started[1], { when: 5, offset: 3, duration: 0.5 });
            expect(steadyWindow(playback, 10.1)).toEqual([]);
        });

        it('rejoins a short comp fragment that holds the playhead and ends before the window start', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0)];
            runWindow(playback, 8, 8.2, 8);

            resolvedParts.value = [compPart(8, 9.85, 0), compPart(9.85, 10, 6), compPart(10, 12, 4)];
            const started = steadyWindow(playback, 9.9);

            expect(started).toHaveLength(2);
            expectStart(sourceReading(3.025), { when: 4.95, offset: 3.025, duration: 0.05 });
            expectStart(sourceReading(2), { when: 5, offset: 2, duration: 1 });
            expect(steadyWindow(playback, 10.1)).toEqual([]);
        });

        it('rejoins a part nudged in time on the same track at the playhead after a cut', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0)];
            runWindow(playback, 8, 8.2, 8);
            const whole = sources[0]!;

            resolvedParts.value = [compPart(6, 10, 0)];
            const started = steadyWindow(playback, 9.9);

            expectStoppedAt(whole, 4.955);
            expect(started).toHaveLength(1);
            expectStart(started[0], { when: 4.95, offset: 1.95, duration: 0.05 });
            expect(steadyWindow(playback, 10.1)).toEqual([]);
        });
    });

    describe('live loop and stretch edits cut stale passes and re-emit changed parts', () => {
        it('cuts the unlooped source and rejoins loop passes when loop is toggled ON during playback', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0)];
            runWindow(playback, 8, 8.2, 8);
            const unlooped = sources[0]!;

            resolvedParts.value = [compPart(8, 12, 0, { loopEnabled: true, loopLength: 1 })];
            const rejoined = steadyWindow(playback, 8.95);

            expectStoppedAt(unlooped, 4.48);
            expect(playback.active).not.toContain(unlooped);
            expect(rejoined).toHaveLength(2);
            expectStart(rejoined[0], { when: 4.475, offset: 0.475, duration: 0.025 });
            expectStart(rejoined[1], { when: 4.5, offset: 0, duration: 0.5 });
            expect(steadyWindow(playback, 9.1)).toEqual([]);
        });

        it('cuts the active loop pass without doubling when loop is toggled OFF during playback', () => {
            const playback = newPlayback();
            const looped = (loopEnabled: boolean) => compPart(8, 9.35, 0, { loopEnabled, loopLength: 1 });
            resolvedParts.value = [looped(true)];
            runWindow(playback, 8, 8.2, 8);
            const iter0 = sources[0]!;
            const iter1Started = steadyWindow(playback, 8.9);
            expect(iter1Started).toHaveLength(1);
            const iter1 = iter1Started[0]!;
            iter0.onended?.();

            resolvedParts.value = [looped(false)];
            const unlooped = steadyWindow(playback, 9.2);

            expectStoppedAt(iter1, 4.605);
            expect(playback.active).toHaveLength(1);
            expect(unlooped).toHaveLength(1);
            expectStart(unlooped[0], { when: 4.6, offset: 0.6, duration: 0.075 });
            expect(steadyWindow(playback, 9.6)).toEqual([]);
        });

        it('rejoins the new loop length at the playhead after an earlier iteration ended', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0, { loopEnabled: true, loopLength: 1 })];
            runWindow(playback, 8, 8.2, 8);
            const iter0 = sources[0]!;
            iter0.onended?.();
            const iter1Started = steadyWindow(playback, 8.9);
            expect(iter1Started).toHaveLength(1);
            const iter1 = iter1Started[0]!;

            resolvedParts.value = [compPart(8, 12, 0, { loopEnabled: true, loopLength: 2 })];
            const rejoined = steadyWindow(playback, 9.95);

            expectStoppedAt(iter1, 4.98);
            expect(playback.active).not.toContain(iter1);
            expect(rejoined).toHaveLength(2);
            expectStart(rejoined[0], { when: 4.975, offset: 0.975, duration: 0.025 });
            expectStart(rejoined[1], { when: 5, offset: 0, duration: 1 });
            expect(playback.active).toHaveLength(2);
            expect(steadyWindow(playback, 10.1)).toEqual([]);
        });

        it('cuts the active source and rejoins at the updated playbackRate when stretch ratio changes', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0, { stretchMode: 'timestretch', stretchRatio: 1 })];
            runWindow(playback, 8, 8.2, 8);
            const original = sources[0]!;

            resolvedParts.value = [compPart(8, 12, 0, { stretchMode: 'timestretch', stretchRatio: 2 })];
            const stretched = steadyWindow(playback, 11.95);

            expectStoppedAt(original, 5.98);
            expect(stretched).toHaveLength(1);
            expectStart(stretched[0], { when: 5.975, offset: 3.95, duration: 0.05 });
            expect(stretched[0]!.playbackRate.value).toBe(2);
            expect(steadyWindow(playback, 11.98)).toEqual([]);
        });

        it('schedules the slowed stretch ratio after a faster-stretched source already ended', () => {
            const shortBuffer = { duration: 1 } as AudioBuffer;
            vi.mocked(getCachedAudioBuffer).mockImplementation(({ bufferId }) =>
                bufferId === 'buf-1' ? shortBuffer : null
            );

            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0, { stretchMode: 'timestretch', stretchRatio: 2 })];
            runWindow(playback, 8, 8.2, 8);
            expect(sources).toHaveLength(1);
            sources[0]!.onended?.();

            resolvedParts.value = [compPart(8, 12, 0, { stretchMode: 'timestretch', stretchRatio: 0.5 })];
            const slowed = steadyWindow(playback, 9.5);

            expect(slowed).toHaveLength(1);
            expectStart(slowed[0], { when: 4.75, offset: 0.375, duration: 0.625 });
            expect(slowed[0]!.playbackRate.value).toBe(0.5);
        });

        it('rejoins an unlooped short-buffer clip at the playhead when stretch ratio slows after onended', () => {
            const shortBuffer = { duration: 1 } as AudioBuffer;
            vi.mocked(getCachedAudioBuffer).mockImplementation(({ bufferId }) =>
                bufferId === 'buf-1' ? shortBuffer : null
            );

            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 9.6, 0, { stretchMode: 'timestretch', stretchRatio: 2 })];
            runWindow(playback, 8, 8.2, 8);
            expect(sources).toHaveLength(1);
            sources[0]!.onended?.();

            resolvedParts.value = [compPart(8, 9.6, 0, { stretchMode: 'timestretch', stretchRatio: 0.5 })];
            const rejoined = steadyWindow(playback, 9.5);

            expect(rejoined).toHaveLength(1);
            expectStart(rejoined[0], { when: 4.75, offset: 0.375, duration: 0.025 });
            expect(rejoined[0]!.playbackRate.value).toBe(0.5);
            expect(steadyWindow(playback, 9.7)).toEqual([]);
        });

        it('rejoins the current loop iteration at the playhead when stretch ratio slows after earlier passes ended', () => {
            const shortBuffer = { duration: 0.5 } as AudioBuffer;
            vi.mocked(getCachedAudioBuffer).mockImplementation(({ bufferId }) =>
                bufferId === 'buf-1' ? shortBuffer : null
            );

            const playback = newPlayback();
            resolvedParts.value = [
                compPart(8, 12, 0, {
                    loopEnabled: true,
                    loopLength: 0.75,
                    stretchMode: 'timestretch',
                    stretchRatio: 2,
                }),
            ];
            runWindow(playback, 8, 8.2, 8);
            expect(sources).toHaveLength(1);
            sources[0]!.onended?.();

            const iter1Started = steadyWindow(playback, 8.55);
            expect(iter1Started).toHaveLength(1);
            iter1Started[0]!.onended?.();

            resolvedParts.value = [
                compPart(8, 12, 0, {
                    loopEnabled: true,
                    loopLength: 0.75,
                    stretchMode: 'timestretch',
                    stretchRatio: 0.5,
                }),
            ];
            const rejoined = steadyWindow(playback, 9.4);

            expect(rejoined).toHaveLength(2);
            expectStart(rejoined[0], { when: 4.7, offset: 0.1625, duration: 0.025 });
            expect(rejoined[0]!.playbackRate.value).toBe(0.5);
            expectStart(rejoined[1], { when: 4.75, offset: 0, duration: 0.1875 });
            expect(rejoined[1]!.playbackRate.value).toBe(0.5);
            expect(steadyWindow(playback, 9.6)).toEqual([]);
        });

        it('re-emits a stretch ratio reverted back after its retired key was superseded', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0, { stretchMode: 'timestretch', stretchRatio: 2 })];
            runWindow(playback, 8, 8.2, 8);
            expect(sources).toHaveLength(1);
            sources[0]!.onended?.();

            resolvedParts.value = [compPart(8, 12, 0, { stretchMode: 'timestretch', stretchRatio: 0.5 })];
            const slowed = steadyWindow(playback, 8.4);
            expect(slowed).toHaveLength(1);
            expectStart(slowed[0], { when: 4.2, offset: 0.1, duration: 0.9 });
            expect(slowed[0]!.playbackRate.value).toBe(0.5);

            resolvedParts.value = [compPart(8, 12, 0, { stretchMode: 'timestretch', stretchRatio: 2 })];
            const reverted = steadyWindow(playback, 8.8);

            expectStoppedAt(slowed[0]!, 4.405);
            expect(reverted).toHaveLength(1);
            expectStart(reverted[0], { when: 4.4, offset: 0.8, duration: 3.2 });
            expect(reverted[0]!.playbackRate.value).toBe(2);
            expect(playback.active).toHaveLength(1);
            expect(steadyWindow(playback, 9.2)).toEqual([]);
        });
    });

    describe('a retired source re-emits when its emission programme changed', () => {
        it('re-emits a loop-enabled part in the next steady window when only loopEnabled changes while loopLength is stored', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0, { loopLength: 2 })];
            runWindow(playback, 8, 8.2, 8);
            expectStart(sources[0], { when: 4, offset: 0, duration: 2 });
            sources[0]!.onended?.();

            resolvedParts.value = [compPart(8, 12, 0, { loopEnabled: true, loopLength: 2 })];
            const restarted = steadyWindow(playback, 8.4);

            expect(restarted).toHaveLength(1);
            expectStart(restarted[0], { when: 4.2, offset: 0.2, duration: 0.8 });
        });

        it('re-emits the full-length loop in the next steady window when loop is enabled after the unlooped source ended', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0)];
            runWindow(playback, 8, 8.2, 8);
            expectStart(sources[0], { when: 4, offset: 0, duration: 2 });
            sources[0]!.onended?.();

            resolvedParts.value = [compPart(8, 12, 0, { loopEnabled: true })];
            const restarted = steadyWindow(playback, 8.4);

            expect(restarted).toHaveLength(1);
            expectStart(restarted[0], { when: 4.2, offset: 0.2, duration: 1.8 });
        });

        it('re-emits the unlooped tail at the playhead after the last loop iteration ended and loop is turned off', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0, { loopEnabled: true, loopLength: 1 })];
            runWindow(playback, 8, 8.2, 8);
            expectStart(sources[0], { when: 4, offset: 0, duration: 0.5 });
            sources[0]!.onended?.();

            const lastPass = steadyWindow(playback, 11);
            expect(lastPass).toHaveLength(1);
            expectStart(lastPass[0], { when: 5.5, offset: 0, duration: 0.5 });
            lastPass[0]!.onended?.();

            resolvedParts.value = [compPart(8, 12, 0, { loopLength: 1 })];
            const restarted = steadyWindow(playback, 11.9);

            expect(restarted).toHaveLength(1);
            expectStart(restarted[0], { when: 5.95, offset: 1.95, duration: 0.05 });
        });

        it('re-emits a timestretched part in the next steady window when stretchMode turns on at the stored ratio', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0, { stretchMode: 'off', stretchRatio: 2 })];
            runWindow(playback, 8, 8.2, 8);
            expectStart(sources[0], { when: 4, offset: 0, duration: 2 });
            expect(sources[0]!.playbackRate.value).toBe(1);
            sources[0]!.onended?.();

            resolvedParts.value = [compPart(8, 12, 0, { stretchMode: 'timestretch', stretchRatio: 2 })];
            const restarted = steadyWindow(playback, 8.4);

            expect(restarted).toHaveLength(1);
            expectStart(restarted[0], { when: 4.2, offset: 0.4, duration: 3.6 });
            expect(restarted[0]!.playbackRate.value).toBe(2);
        });

        it('re-emits a looped part in the next steady window when only loopLength changes', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0, { loopEnabled: true, loopLength: 1 })];
            runWindow(playback, 8, 8.2, 8);
            expectStart(sources[0], { when: 4, offset: 0, duration: 0.5 });
            sources[0]!.onended?.();

            resolvedParts.value = [compPart(8, 12, 0, { loopEnabled: true, loopLength: 2 })];
            const restarted = steadyWindow(playback, 8.4);

            expect(restarted).toHaveLength(1);
            expectStart(restarted[0], { when: 4.2, offset: 0.2, duration: 0.8 });
        });

        it('re-emits a looped part in the next steady window when only loopOriginBeat moves its phase', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0, { loopEnabled: true, loopLength: 2, loopOriginBeat: 8 })];
            runWindow(playback, 8, 8.2, 8);
            expectStart(sources[0], { when: 4, offset: 0, duration: 1 });
            sources[0]!.onended?.();

            resolvedParts.value = [compPart(8, 12, 0, { loopEnabled: true, loopLength: 2, loopOriginBeat: 9 })];
            const restarted = steadyWindow(playback, 8.4);

            expect(restarted).toHaveLength(2);
            expectStart(restarted[0], { when: 4.2, offset: 1.2, duration: 0.3 });
            expectStart(restarted[1], { when: 4.5, offset: 0.5, duration: 0.5 });
        });

        it('re-emits a looped part in the next steady window when only audioLoopStartSeconds changes', () => {
            const playback = newPlayback();
            resolvedParts.value = [
                compPart(8, 12, 0, {
                    loopEnabled: true,
                    loopLength: 2,
                    audioOffsetSeconds: 0,
                    audioLoopStartSeconds: 0.25,
                }),
            ];
            runWindow(playback, 8, 8.2, 8);
            expectStart(sources[0], { when: 4, offset: 0, duration: 1 });
            sources[0]!.onended?.();

            resolvedParts.value = [
                compPart(8, 12, 0, {
                    loopEnabled: true,
                    loopLength: 2,
                    audioOffsetSeconds: 0,
                    audioLoopStartSeconds: 0.5,
                }),
            ];
            const restarted = steadyWindow(playback, 8.4);

            expect(restarted).toHaveLength(1);
            expectStart(restarted[0], { when: 4.2, offset: 0.2, duration: 0.8 });
        });

        it('re-emits a looped part in the next steady window when only audioLoopPassEntrySeconds changes', () => {
            const playback = newPlayback();
            resolvedParts.value = [
                compPart(8, 12, 0, {
                    loopEnabled: true,
                    loopLength: 2,
                    audioOffsetSeconds: 0,
                    audioLoopPassEntrySeconds: 0.25,
                }),
            ];
            runWindow(playback, 8, 8.2, 8);
            expectStart(sources[0], { when: 4, offset: 0, duration: 1 });
            sources[0]!.onended?.();

            resolvedParts.value = [
                compPart(8, 12, 0, {
                    loopEnabled: true,
                    loopLength: 2,
                    audioOffsetSeconds: 0,
                    audioLoopPassEntrySeconds: 0.5,
                }),
            ];
            const restarted = steadyWindow(playback, 8.4);

            expect(restarted).toHaveLength(1);
            expectStart(restarted[0], { when: 4.2, offset: 0.2, duration: 0.8 });
        });

        it('re-emits a looped part in the next steady window when only audioLoopPassOriginBeat changes', () => {
            const playback = newPlayback();
            resolvedParts.value = [
                compPart(8, 12, 0, {
                    loopEnabled: true,
                    loopLength: 2,
                    audioOffsetSeconds: 0,
                    audioLoopPassOriginBeat: 8,
                }),
            ];
            runWindow(playback, 8, 8.2, 8);
            expectStart(sources[0], { when: 4, offset: 0, duration: 1 });
            sources[0]!.onended?.();

            resolvedParts.value = [
                compPart(8, 12, 0, {
                    loopEnabled: true,
                    loopLength: 2,
                    audioOffsetSeconds: 0,
                    audioLoopPassOriginBeat: 7,
                }),
            ];
            const restarted = steadyWindow(playback, 8.4);

            expect(restarted).toHaveLength(2);
            expectStart(restarted[0], { when: 4.2, offset: 0.2, duration: 0.3 });
            expectStart(restarted[1], { when: 4.5, offset: 0, duration: 0.5 });
        });

        it('re-emits in the next steady window when only audioOffsetBeats changes the source offset', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0)];
            runWindow(playback, 8, 8.2, 8);
            expectStart(sources[0], { when: 4, offset: 0, duration: 2 });
            sources[0]!.onended?.();

            resolvedParts.value = [compPart(8, 12, 2)];
            const restarted = steadyWindow(playback, 8.4);

            expect(restarted).toHaveLength(1);
            expectStart(restarted[0], { when: 4.2, offset: 1.2, duration: 1.8 });
        });

        it('re-emits in the next steady window when only audioOffsetSeconds changes the source offset', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0, { audioOffsetSeconds: 0 })];
            runWindow(playback, 8, 8.2, 8);
            expectStart(sources[0], { when: 4, offset: 0, duration: 2 });
            sources[0]!.onended?.();

            resolvedParts.value = [compPart(8, 12, 0, { audioOffsetSeconds: 1 })];
            const restarted = steadyWindow(playback, 8.4);

            expect(restarted).toHaveLength(1);
            expectStart(restarted[0], { when: 4.2, offset: 1.2, duration: 1.8 });
        });

        it('re-emits in the next steady window when only audioUnwrappedOffsetSeconds changes', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0, { audioOffsetSeconds: 0, audioUnwrappedOffsetSeconds: 0 })];
            runWindow(playback, 8, 8.2, 8);
            expectStart(sources[0], { when: 4, offset: 0, duration: 2 });
            sources[0]!.onended?.();

            resolvedParts.value = [compPart(8, 12, 0, { audioOffsetSeconds: 0, audioUnwrappedOffsetSeconds: 0.5 })];
            const restarted = steadyWindow(playback, 8.4);

            expect(restarted).toHaveLength(1);
            expectStart(restarted[0], { when: 4.2, offset: 0.2, duration: 1.8 });
        });

        it('rejoins the rest of a clip at the playhead when its cached buffer was replaced after onended', () => {
            const playback = newPlayback();
            const shortBuffer = { duration: 1 } as AudioBuffer;
            vi.mocked(getCachedAudioBuffer).mockImplementation(({ bufferId }) =>
                bufferId === 'buf-1' ? shortBuffer : null
            );
            resolvedParts.value = [compPart(8, 12, 0)];
            runWindow(playback, 8, 8.2, 8);
            expectStart(sources[0], { when: 4, offset: 0, duration: 1 });
            sources[0]!.onended?.();

            const longBuffer = { duration: 20 } as AudioBuffer;
            vi.mocked(getCachedAudioBuffer).mockImplementation(({ bufferId }) =>
                bufferId === 'buf-1' ? longBuffer : null
            );
            const restarted = steadyWindow(playback, 11.9);

            expect(restarted).toHaveLength(1);
            expectStart(restarted[0], { when: 5.95, offset: 1.95, duration: 0.05 });
            expect(steadyWindow(playback, 11.98)).toEqual([]);
        });

        it('rejoins a shorter replacement clip that starts before the look-ahead window after the old clip ended', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0)];
            runWindow(playback, 8, 8.2, 8);
            expectStart(sources[0], { when: 4, offset: 0, duration: 2 });
            sources[0]!.onended?.();

            resolvedParts.value = [compPart(8, 9.95, 0, { id: 'clip-2' })];
            const restarted = steadyWindow(playback, 9.9);

            expect(restarted).toHaveLength(1);
            expectStart(restarted[0], { when: 4.95, offset: 0.95, duration: 0.025 });
        });

        it('rejoins the compensated loop tail at the playhead after a stretch ratio edit', () => {
            vi.mocked(getCompensationDelay).mockReturnValue(0.25);
            const playback = newPlayback();
            resolvedParts.value = [
                compPart(8, 12, 0, {
                    loopEnabled: true,
                    loopLength: 1,
                    stretchMode: 'timestretch',
                    stretchRatio: 1,
                }),
            ];
            runWindow(playback, 8, 8.2, 8);
            expectStart(sources[0], { when: 4.25, offset: 0, duration: 0.5 });
            sources[0]!.onended?.();

            resolvedParts.value = [
                compPart(8, 12, 0, {
                    loopEnabled: true,
                    loopLength: 1,
                    stretchMode: 'timestretch',
                    stretchRatio: 2,
                }),
            ];
            const restarted = steadyWindow(playback, 9.1);

            expect(restarted).toHaveLength(2);
            expectStart(restarted[0], { when: 4.55, offset: 0.6, duration: 0.4 });
            expect(restarted[0]!.playbackRate.value).toBe(2);
            expectStart(restarted[1], { when: 4.75, offset: 0, duration: 1 });
            expect(restarted[1]!.playbackRate.value).toBe(2);
        });

        it('rejoins at the playhead when only startBeat changes inside the same region bounds', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 9.8, 0)];
            runWindow(playback, 8, 8.2, 8);
            expectStart(sources[0], { when: 4, offset: 0, duration: 0.9 });
            sources[0]!.onended?.();

            resolvedParts.value = [compPart(8, 9.8, 0, { startBeat: 9.75 })];
            const restarted = steadyWindow(playback, 9.7);

            expect(restarted).toHaveLength(1);
            expectStart(restarted[0], { when: 4.875, offset: 0, duration: 0.025 });
        });

        it('rejoins at the playhead when only endBeat changes inside the same region bounds', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0)];
            runWindow(playback, 8, 8.2, 8);
            expectStart(sources[0], { when: 4, offset: 0, duration: 2 });
            sources[0]!.onended?.();

            resolvedParts.value = [compPart(8, 12, 0, { endBeat: 8.55 })];
            const restarted = steadyWindow(playback, 8.4);

            expect(restarted).toHaveLength(1);
            expectStart(restarted[0], { when: 4.2, offset: 0.2, duration: 0.075 });
        });

        it('rejoins the audible loop tail at the playhead when compensation changes after the iteration ended', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0, { loopEnabled: true, loopLength: 1 })];
            runWindow(playback, 8, 8.2, 8);
            expectStart(sources[0], { when: 4, offset: 0, duration: 0.5 });
            sources[0]!.onended?.();

            vi.mocked(getCompensationDelay).mockReturnValue(0.25);
            const restarted = steadyWindow(playback, 9.02);

            expect(restarted).toHaveLength(2);
            expectStart(restarted[0], { when: 4.51, offset: 0.26, duration: 0.24 });
            expectStart(restarted[1], { when: 4.75, offset: 0, duration: 0.5 });
        });

        it('rejoins the changed ratio after the clip moved to another track and its old source ended', () => {
            const playback = newPlayback();
            const trackOf = (id: string) => ({
                id,
                kind: 'audio',
                muted: false,
                sends: [],
                clips: [],
                freezeState: { status: 'active', frozenBufferId: null },
            });
            trackStoreState.value = { tracks: ['track-a', 'track-b'].map(trackOf) };
            resolvedParts.byTrack = {
                'track-a': [compPart(8, 9.6, 0, { stretchMode: 'timestretch', stretchRatio: 2 })],
                'track-b': [],
            };
            runWindow(playback, 8, 8.2, 8);
            expectStart(sources[0], { when: 4, offset: 0, duration: 1.6 });
            sources[0]!.onended?.();

            resolvedParts.byTrack = {
                'track-a': [],
                'track-b': [compPart(8, 9.6, 0, { stretchMode: 'timestretch', stretchRatio: 0.5 })],
            };
            const restarted = steadyWindow(playback, 9.5);

            expect(restarted).toHaveLength(1);
            expectStart(restarted[0], { when: 4.75, offset: 0.375, duration: 0.025 });
        });

        it('rejoins a new clip-id replacement on another track after the old clip ended', () => {
            const playback = newPlayback();
            const trackOf = (id: string) => ({
                id,
                kind: 'audio',
                muted: false,
                sends: [],
                clips: [],
                freezeState: { status: 'active', frozenBufferId: null },
            });
            trackStoreState.value = { tracks: ['track-a', 'track-b'].map(trackOf) };
            resolvedParts.byTrack = { 'track-a': [compPart(8, 12, 0)], 'track-b': [] };
            runWindow(playback, 8, 8.2, 8);
            expectStart(sources[0], { when: 4, offset: 0, duration: 2 });
            sources[0]!.onended?.();

            resolvedParts.byTrack = {
                'track-a': [],
                'track-b': [compPart(8, 12, 0, { id: 'clip-2' })],
            };
            const restarted = steadyWindow(playback, 11.95);

            expect(restarted).toHaveLength(1);
            expectStart(restarted[0], { when: 5.975, offset: 1.975, duration: 0.025 });
        });

        it('rejoins an adjacent new clip-id replacement that starts at the retired span end', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0)];
            runWindow(playback, 8, 8.2, 8);
            expectStart(sources[0], { when: 4, offset: 0, duration: 2 });
            sources[0]!.onended?.();

            resolvedParts.value = [compPart(12, 12.09, 0, { id: 'clip-2' })];
            const restarted = steadyWindow(playback, 12);

            expect(restarted).toHaveLength(1);
            expectStart(restarted[0], { when: 6, offset: 0, duration: 0.045 });
        });

        it('selects the loop iteration from the integrated inverse under a non-flat tempo map', () => {
            tempoMapStore.value = {
                changes: [
                    { id: 'a', beat: 0, tempo: 480, curve: 'instant' },
                    { id: 'b', beat: 9.5, tempo: 120, curve: 'instant' },
                ],
            };
            vi.mocked(getCompensationDelay).mockReturnValue(0.25);
            const playback = newPlayback();
            resolvedParts.value = [
                compPart(8, 12, 0, { loopEnabled: true, loopLength: 1, stretchMode: 'timestretch', stretchRatio: 1 }),
            ];
            runWindow(playback, 8, 8.2, 8);
            expectStart(sources[0], { when: 4.25, offset: 0, duration: 0.125 });
            sources[0]!.onended?.();

            resolvedParts.value = [
                compPart(8, 12, 0, { loopEnabled: true, loopLength: 1, stretchMode: 'timestretch', stretchRatio: 2 }),
            ];
            const restarted = steadyWindow(playback, 9.6);

            expect(restarted).toHaveLength(2);
            expectStart(restarted[0], { when: 4.8125, offset: 0, duration: 0.25 });
            expect(restarted[0]!.playbackRate.value).toBe(2);
            expectStart(restarted[1], { when: 4.9375, offset: 0, duration: 0.625 });
            expect(restarted[1]!.playbackRate.value).toBe(2);
        });

        it('rejoins after a gain edit past loopEnd without treating the compensated beat as the seam gate', () => {
            vi.mocked(getCompensationDelay).mockReturnValue(0.25);
            const playback = newPlayback({
                ...defaultTransportState,
                isLooping: true,
                loopStart: 0,
                loopEnd: 4,
            });
            const clip = (gain: number) => compPart(4, 4.35, 0, { gain });
            resolvedParts.value = [clip(1)];
            runWindow(playback, 4, 4.2, 4);
            expectStart(sources[0], { when: 2.25, offset: 0, duration: 0.175 });
            const original = sources[0]!;

            resolvedParts.value = [clip(0.5)];
            const restarted = steadyWindow(playback, 4.2);

            expectStoppedAt(original, 2.1);
            expect(playback.active).not.toContain(original);
            expect(restarted).toHaveLength(1);
            expectStart(restarted[0], { when: 2.25, offset: 0, duration: 0.175 });
        });

        it('keeps the incoming pass start after a compensated seam instead of shifting into the pre-loop tail', () => {
            vi.mocked(getCompensationDelay).mockReturnValue(0.25);
            const playback = newPlayback({ ...defaultTransportState, isLooping: true, loopStart: 4, loopEnd: 12 });
            const looping = (gain: number) => compPart(0, 16, 0, { loopEnabled: true, loopLength: 4, gain });
            resolvedParts.value = [looping(1)];
            runWindow(playback, 4, 12, 3.8, 10);
            expect(sources).toHaveLength(2);
            expectStart(sources[0], { when: 10.35, offset: 0, duration: 2 });
            expectStart(sources[1], { when: 12.35, offset: 0, duration: 2 });

            schedulerSession.lastLoopSeamAudioTime = 10;
            audioClock.seconds = 10.1;
            resolvedParts.value = [looping(0.5)];
            const before = sources.length;
            scheduleAudioClips(4.4, 4.6, 4.2, playback.scheduled, new Set(), playback.active, playback.transport);

            const restarted = sources.slice(before);
            expect(restarted).toHaveLength(1);
            expectStart(restarted[0], { when: 10.25, offset: 0, duration: 2 });
        });

        it('keeps the loopStart iteration for a seam rejoin when loopLength is shorter than the lookahead', () => {
            vi.mocked(getCompensationDelay).mockReturnValue(0.25);
            const playback = newPlayback({ ...defaultTransportState, isLooping: true, loopStart: 4, loopEnd: 12 });
            const looping = (gain: number) => compPart(0, 16, 0, { loopEnabled: true, loopLength: 0.25, gain });
            resolvedParts.value = [looping(1)];
            runWindow(playback, 4, 4.25, 3.8, 10);
            expect(sources).toHaveLength(1);
            expectStart(sources[0], { when: 10.35, offset: 0, duration: 0.125 });

            schedulerSession.lastLoopSeamAudioTime = 10;
            audioClock.seconds = 10.1;
            resolvedParts.value = [looping(0.5)];
            const before = sources.length;
            scheduleAudioClips(4.4, 4.6, 4.2, playback.scheduled, new Set(), playback.active, playback.transport);

            const restarted = sources.slice(before);
            expect(restarted).toHaveLength(3);
            expectStart(restarted[0], { when: 10.25, offset: 0, duration: 0.125 });
            expectStart(restarted[1], { when: 10.375, offset: 0, duration: 0.125 });
            expectStart(restarted[2], { when: 10.5, offset: 0, duration: 0.125 });
        });

        it('uses audibleBeat to rejoin once the compensated seam fence has expired by time', () => {
            vi.mocked(getCompensationDelay).mockReturnValue(0.25);
            const playback = newPlayback({ ...defaultTransportState, isLooping: true, loopStart: 4, loopEnd: 12 });
            const looping = (gain: number) => compPart(0, 16, 0, { loopEnabled: true, loopLength: 4, gain });
            resolvedParts.value = [looping(1)];
            runWindow(playback, 4, 12, 3.8, 10);
            expect(sources).toHaveLength(2);

            schedulerSession.lastLoopSeamAudioTime = 10;
            audioClock.seconds = 10.3;
            resolvedParts.value = [looping(0.5)];
            const before = sources.length;
            scheduleAudioClips(4.4, 4.6, 4.2, playback.scheduled, new Set(), playback.active, playback.transport);

            const restarted = sources.slice(before);
            expect(restarted).toHaveLength(2);
            expectStart(restarted[0], { when: 10.3, offset: 1.85, duration: 0.15 });
            expectStart(restarted[1], { when: 10.45, offset: 0, duration: 2 });
        });

        it('ignores a stale seam timestamp while the transport is not looping', () => {
            vi.mocked(getCompensationDelay).mockReturnValue(0.25);
            const playback = newPlayback({
                ...defaultTransportState,
                isLooping: false,
                loopStart: 9,
                loopEnd: 12,
            });
            const looping = (ratio: number) =>
                compPart(8, 12, 0, {
                    loopEnabled: true,
                    loopLength: 0.5,
                    stretchMode: 'timestretch',
                    stretchRatio: ratio,
                });
            resolvedParts.value = [looping(1)];
            runWindow(playback, 8, 8.2, 8);
            expectStart(sources[0], { when: 4.25, offset: 0, duration: 0.25 });
            sources[0]!.onended?.();

            schedulerSession.lastLoopSeamAudioTime = 4.5;
            resolvedParts.value = [looping(2)];
            const before = sources.length;
            runWindow(playback, 9.3, 9.8, 9.1);

            const restarted = sources.slice(before);
            expect(restarted).toHaveLength(3);
            expectStart(restarted[0], { when: 4.55, offset: 0.1, duration: 0.4 });
            expectStart(restarted[1], { when: 4.75, offset: 0, duration: 0.5 });
            expectStart(restarted[2], { when: 5, offset: 0, duration: 0.5 });
        });

        it('keeps a part at loopEnd out of a window that opens past it while the playhead is still inside the loop', () => {
            vi.mocked(getCompensationDelay).mockReturnValue(0.25);
            const playback = newPlayback({
                ...defaultTransportState,
                isLooping: true,
                loopStart: 0,
                loopEnd: 4,
            });
            resolvedParts.value = [compPart(3.5, 3.9, 0)];
            runWindow(playback, 3.5, 3.9, 3.5);
            expectStart(sources[0], { when: 2, offset: 0, duration: 0.2 });

            resolvedParts.value = [compPart(4, 8, 0, { id: 'clip-2' })];
            const restarted = steadyWindow(playback, 3.9);

            expect(restarted).toEqual([]);
        });

        it('reads track compensation once per scheduling pass when scanning loop-iteration metadata', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0, { loopEnabled: true, loopLength: 1 })];
            runWindow(playback, 8, 12, 8);
            expect(sources).toHaveLength(4);
            for (const source of sources) {
                source.onended?.();
            }
            expect(playback.active).toEqual([]);
            vi.mocked(getCompensationDelay).mockClear();

            expect(steadyWindow(playback, 8.4)).toEqual([]);
            expect(getCompensationDelay).toHaveBeenCalledTimes(1);
        });

        it('does not scan every recorded loop iteration on an unchanged tick', () => {
            const playback = newPlayback();
            const iterations = 512;
            resolvedParts.value = [compPart(8, 12, 0, { loopEnabled: true, loopLength: 4 / iterations })];
            runWindow(playback, 8, 12, 8);
            expect(sources).toHaveLength(iterations);
            for (const source of sources) {
                source.onended?.();
            }

            const originalHas = playback.scheduled.has.bind(playback.scheduled);
            let hasCalls = 0;
            playback.scheduled.has = (key: string) => {
                hasCalls += 1;
                return originalHas(key);
            };
            gainEnvelopeReads.count = 0;

            expect(steadyWindow(playback, 8.4)).toEqual([]);
            expect(hasCalls).toBeLessThan(64);
            expect(gainEnvelopeReads.count).toBe(2);
        });

        it('does not build keys or buffers for distant clips on an unchanged tick', () => {
            const playback = newPlayback();
            const distant = Array.from({ length: 2000 }, (_, index) =>
                compPart(1000 + index * 2, 1001 + index * 2, 0, { id: `distant-${index}` })
            );
            resolvedParts.value = [compPart(8, 12, 0), ...distant];
            runWindow(playback, 8, 8.2, 8);
            expect(sources).toHaveLength(1);
            vi.mocked(getCachedAudioBuffer).mockClear();
            gainEnvelopeReads.count = 0;

            expect(steadyWindow(playback, 8.4)).toEqual([]);
            expect(vi.mocked(getCachedAudioBuffer).mock.calls.length).toBe(2);
            expect(gainEnvelopeReads.count).toBe(4);
        });

        it('does not serialize every emitted part key on an unchanged tick or after the dedup set clears', () => {
            const playback = newPlayback();
            const clipCount = 128;
            const clipLengthBeats = 0.1;
            const emittedBuffer = { duration: 20 } as AudioBuffer;
            vi.mocked(getCachedAudioBuffer).mockImplementation(({ bufferId }) =>
                bufferId.startsWith('emitted-buffer-') ? emittedBuffer : null
            );
            resolvedParts.value = Array.from({ length: clipCount }, (_, index) =>
                compPart(8 + index * clipLengthBeats, 8 + (index + 1) * clipLengthBeats, 0, {
                    id: `emitted-${index}`,
                    audioBufferId: `emitted-buffer-${index}`,
                })
            );
            runWindow(playback, 8, 8.2, 8);
            for (let index = 1; index <= clipCount; index += 1) {
                steadyWindow(playback, 8 + index * clipLengthBeats);
            }
            expect(sources).toHaveLength(clipCount);
            for (const source of sources) {
                source.onended?.();
            }
            expect(playback.active).toEqual([]);
            expect(scheduledAudioPartKeys.scheduledPartMetadataCount(playback.scheduled)).toBe(clipCount);

            const afterPlaythrough = 8 + (clipCount + 1) * clipLengthBeats;
            vi.mocked(getCachedAudioBuffer).mockClear();
            gainEnvelopeReads.count = 0;
            expect(steadyWindow(playback, afterPlaythrough)).toEqual([]);
            expect(vi.mocked(getCachedAudioBuffer)).not.toHaveBeenCalled();
            expect(gainEnvelopeReads.count).toBe(1);

            const changedIndex = 73;
            const changedKey = (sources[changedIndex] as unknown as ScheduledPartSource).scheduledPart!.scheduledKey;
            expect(playback.scheduled.has(changedKey)).toBe(true);
            (resolvedParts.value[changedIndex] as { gain: number }).gain = 0.5;
            vi.mocked(getCachedAudioBuffer).mockClear();
            gainEnvelopeReads.count = 0;
            expect(steadyWindow(playback, afterPlaythrough)).toEqual([]);
            expect(playback.scheduled.has(changedKey)).toBe(false);
            expect(scheduledAudioPartKeys.scheduledPartMetadataCount(playback.scheduled)).toBe(clipCount - 1);

            playback.scheduled.clear();
            scheduledAudioPartKeys.clearScheduledPartMetadata(playback.scheduled);
            expect(scheduledAudioPartKeys.scheduledPartMetadataCount(playback.scheduled)).toBe(0);
            vi.mocked(getCachedAudioBuffer).mockClear();
            gainEnvelopeReads.count = 0;
            expect(steadyWindow(playback, afterPlaythrough)).toEqual([]);
            expect(vi.mocked(getCachedAudioBuffer)).not.toHaveBeenCalled();
            expect(gainEnvelopeReads.count).toBe(0);
        });

        it('drops only the record whose dedup key was cleared while its part still matches the programme', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0), compPart(8, 12, 6, { id: 'clip-2' })];
            runWindow(playback, 8, 8.2, 8);
            const stale = sources[0] as unknown as ScheduledPartSource;
            const retained = sources[1] as unknown as ScheduledPartSource;
            const staleTag = stale.scheduledPart!;
            const retainedTag = retained.scheduledPart!;
            expect(scheduledAudioPartKeys.scheduledPartMetadataCount(playback.scheduled)).toBe(2);

            sources[0]!.onended?.();
            playback.scheduled.delete(staleTag.scheduledKey);

            expect(steadyWindow(playback, 20)).toEqual([]);
            expect(playback.scheduled.has(retainedTag.scheduledKey)).toBe(true);
            expect(playback.active).toContain(retained);
            expect(scheduledAudioPartKeys.scheduledPartMetadataCount(playback.scheduled)).toBe(1);
        });

        it('releases scheduled-part metadata with the scheduler session set', () => {
            schedulerSession.clearScheduledAudioClips();
            const playback = newPlayback();
            playback.scheduled = schedulerSession.scheduledAudioClips;
            resolvedParts.value = [compPart(8, 12, 0)];
            runWindow(playback, 8, 8.2, 8);
            expect(scheduledAudioPartKeys.scheduledPartMetadataCount(playback.scheduled)).toBe(1);

            schedulerSession.clearScheduledAudioClips();
            expect(playback.scheduled.size).toBe(0);
            expect(scheduledAudioPartKeys.scheduledPartMetadataCount(playback.scheduled)).toBe(0);
        });

        it('releases scheduled-part metadata through the shared dispose hook', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0)];
            runWindow(playback, 8, 8.2, 8);
            expect(scheduledAudioPartKeys.scheduledPartMetadataCount(playback.scheduled)).toBe(1);

            disposeAudioClipScheduling();
            expect(scheduledAudioPartKeys.scheduledPartMetadataCount(playback.scheduled)).toBe(0);
        });
    });

    describe('a pending frozen-media handoff', () => {
        it('skips only its own source when muting and re-emits the live source once on unmute', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0, { id: 'protected' }), compPart(8, 12, 0, { id: 'live' })];
            runWindow(playback, 8, 8.2, 8);
            expect(sources).toHaveLength(2);
            const protectedSource = sources.find(
                (source) => (source as unknown as ScheduledPartSource).scheduledPart?.clipId === 'protected'
            )!;
            const live = sources.find(
                (source) => (source as unknown as ScheduledPartSource).scheduledPart?.clipId === 'live'
            )!;
            const protectedTag = (protectedSource as unknown as ScheduledPartSource).scheduledPart!;
            const liveTag = (live as unknown as ScheduledPartSource).scheduledPart!;
            (protectedSource as unknown as ScheduledPartSource).scheduledStopTime = 4.5;
            (protectedSource as unknown as ScheduledPartSource).scheduledMediaOwnerStopTime = 4.5;

            trackStoreState.value = { tracks: [trackFixture('track-1', { muted: true })] };
            runWindow(playback, 8.2, 8.4, 8.2, 4.2);
            expect(protectedSource.stop).not.toHaveBeenCalled();
            expect(live.stop).toHaveBeenCalledTimes(1);
            expect(playback.active).toContain(protectedSource);
            expect(playback.active).not.toContain(live);
            expect(playback.scheduled.has(protectedTag.scheduledKey)).toBe(true);
            expect(playback.scheduled.has(liveTag.scheduledKey)).toBe(false);
            expect(scheduledAudioPartKeys.scheduledPartMetadataCount(playback.scheduled)).toBe(1);

            trackStoreState.value = { tracks: [trackFixture('track-1')] };
            runWindow(playback, 8.2, 8.4, 8.3, 4.3);
            expect(sources).toHaveLength(3);
            expect(
                sources.filter((source) => (source as unknown as ScheduledPartSource).scheduledPart?.clipId === 'live')
            ).toHaveLength(2);
            expect(
                playback.active.filter(
                    (source) => (source as unknown as ScheduledPartSource).scheduledPart?.clipId === 'live'
                )
            ).toHaveLength(1);
        });
    });

    describe('a cut on one track rejoins its replacement on another', () => {
        it.each([
            ['after', ['track-a', 'track-b']],
            ['before', ['track-b', 'track-a']],
        ])('rejoins the tail of a clip moved to a track listed %s its old one, near its end', (_order, trackOrder) => {
            const playback = newPlayback();
            const trackOf = (id: string) => ({
                id,
                kind: 'audio',
                muted: false,
                sends: [],
                clips: [],
                freezeState: { status: 'active', frozenBufferId: null },
            });
            trackStoreState.value = { tracks: trackOrder.map(trackOf) };
            resolvedParts.byTrack = { 'track-a': [compPart(8, 12, 0)], 'track-b': [] };
            runWindow(playback, 8, 8.2, 8);
            const whole = sources[0]!;

            resolvedParts.byTrack = { 'track-a': [], 'track-b': [compPart(8, 12, 0)] };
            const started = steadyWindow(playback, 11.95);

            expectStoppedAt(whole, 5.975 + 0.005);
            expect(started).toHaveLength(1);
            expectStart(started[0], { when: 5.975, offset: 1.975, duration: 0.025 });
            expect(steadyWindow(playback, 11.98)).toEqual([]);
        });
    });

    describe('an ended clip moved off an unavailable old track re-emits on its new track', () => {
        const trackOf = (id: string, overrides: Record<string, unknown> = {}) => ({
            id,
            kind: 'audio',
            muted: false,
            sends: [],
            clips: [],
            freezeState: { status: 'active', frozenBufferId: null },
            ...overrides,
        });

        it.each(['muted', 'frozen', 'deleted'] as const)(
            're-emits the identical clip in the next steady window after its old track is %s',
            (unavailable) => {
                const playback = newPlayback();
                trackStoreState.value = { tracks: [trackOf('track-a'), trackOf('track-b')] };
                resolvedParts.byTrack = { 'track-a': [compPart(8, 12, 0)], 'track-b': [] };
                runWindow(playback, 8, 8.2, 8);
                expectStart(sources[0], { when: 4, offset: 0, duration: 2 });
                sources[0]!.onended?.();

                if (unavailable === 'muted') {
                    trackStoreState.value = { tracks: [trackOf('track-a', { muted: true }), trackOf('track-b')] };
                } else if (unavailable === 'frozen') {
                    trackStoreState.value = {
                        tracks: [
                            trackOf('track-a', {
                                freezeState: { status: 'frozen', frozenBufferId: 'frozen-a' },
                            }),
                            trackOf('track-b'),
                        ],
                    };
                } else {
                    trackStoreState.value = { tracks: [trackOf('track-b')] };
                }
                resolvedParts.byTrack = { 'track-a': [], 'track-b': [compPart(8, 12, 0)] };

                const restarted = steadyWindow(playback, 9.9);

                expect(restarted).toHaveLength(1);
                expectStart(restarted[0], { when: 4.95, offset: 0.95, duration: 1.05 });
            }
        );

        it('rejoins a short identical clip after its old track is muted', () => {
            const playback = newPlayback();
            trackStoreState.value = { tracks: [trackOf('track-a'), trackOf('track-b')] };
            resolvedParts.byTrack = { 'track-a': [compPart(8, 9.95, 0)], 'track-b': [] };
            runWindow(playback, 8, 8.2, 8);
            expectStart(sources[0], { when: 4, offset: 0, duration: 0.975 });
            sources[0]!.onended?.();

            trackStoreState.value = { tracks: [trackOf('track-a', { muted: true }), trackOf('track-b')] };
            resolvedParts.byTrack = { 'track-a': [], 'track-b': [compPart(8, 9.95, 0)] };

            const restarted = steadyWindow(playback, 9.9);

            expect(restarted).toHaveLength(1);
            expectStart(restarted[0], { when: 4.95, offset: 0.95, duration: 0.025 });
        });
    });

    describe('an unrelated overlap on another track is not replacement evidence', () => {
        const trackOf = (id: string, overrides: Record<string, unknown> = {}) => ({
            id,
            kind: 'audio',
            muted: false,
            sends: [],
            clips: [],
            freezeState: { status: 'active', frozenBufferId: null },
            ...overrides,
        });

        it('keeps a never-emitted clip silent when its old clip is muted beside another track overlap', () => {
            const playback = newPlayback();
            trackStoreState.value = { tracks: [trackOf('track-a'), trackOf('track-b')] };
            const oldClip = compPart(8, 9.6, 0, { id: 'clip-a' });
            const neverEmitted = compPart(9.8, 10, 0, { id: 'clip-c' });
            const unrelated = compPart(8, 9.5, 0, { id: 'clip-b' });
            resolvedParts.byTrack = { 'track-a': [oldClip], 'track-b': [unrelated] };
            runWindow(playback, 8, 8.2, 8);
            expect(sources).toHaveLength(2);
            sources[0]!.onended?.();

            resolvedParts.byTrack = {
                'track-a': [compPart(8, 9.6, 0, { id: 'clip-a', muted: true }), neverEmitted],
                'track-b': [unrelated],
            };

            expect(steadyWindow(playback, 9.9)).toEqual([]);
        });

        it('keeps a never-emitted clip silent when its old track is muted beside another track overlap', () => {
            const playback = newPlayback();
            trackStoreState.value = { tracks: [trackOf('track-a'), trackOf('track-b')] };
            const oldClip = compPart(8, 9.6, 0, { id: 'clip-a' });
            const neverEmitted = compPart(9.8, 10, 0, { id: 'clip-c' });
            const unrelated = compPart(8, 9.5, 0, { id: 'clip-b' });
            resolvedParts.byTrack = { 'track-a': [oldClip], 'track-b': [unrelated, neverEmitted] };
            runWindow(playback, 8, 8.2, 8);
            expect(sources).toHaveLength(2);
            sources[0]!.onended?.();

            trackStoreState.value = { tracks: [trackOf('track-a', { muted: true }), trackOf('track-b')] };

            expect(steadyWindow(playback, 9.9)).toEqual([]);
        });
    });

    describe('a muted track retires only after cutting the source that owns its keys', () => {
        it('re-emits an unlooped live clip once after unmuting', () => {
            const playback = newPlayback();
            trackStoreState.value = { tracks: [trackFixture('track-a')] };
            resolvedParts.value = [compPart(8, 20, 0)];
            runWindow(playback, 8, 8.2, 8);
            expect(sources).toHaveLength(1);
            expectStart(sources[0], { when: 4, offset: 0, duration: 6 });
            const original = sources[0]!;

            trackStoreState.value = { tracks: [trackFixture('track-a', { muted: true })] };
            const beforeMute = sources.length;
            runWindow(playback, 8.2, 8.4, 8.2);
            expect(sources.slice(beforeMute)).toEqual([]);
            expect(playback.active).toEqual([]);
            expect(original.stop).toHaveBeenCalled();

            trackStoreState.value = { tracks: [trackFixture('track-a')] };
            const beforeUnmute = sources.length;
            runWindow(playback, 8.4, 8.6, 8.4);
            const restarted = sources.slice(beforeUnmute);

            expect(restarted).toHaveLength(1);
            expectStart(restarted[0], { when: 4.2, offset: 0.2, duration: 5.8 });
            expect(playback.active).toHaveLength(1);
        });
    });

    describe('a muted track rejoins on unmute under the steady window shape', () => {
        it('rejoins the current looping pass at the unmute playhead', () => {
            const playback = newPlayback();
            trackStoreState.value = { tracks: [trackFixture('track-a')] };
            resolvedParts.value = [compPart(8, 20, 0, { loopEnabled: true, loopLength: 1 })];
            runWindow(playback, 8, 8.2, 8);
            expectStart(sources[0], { when: 4, offset: 0, duration: 0.5 });

            trackStoreState.value = { tracks: [trackFixture('track-a', { muted: true })] };
            expect(steadyWindow(playback, 8.8)).toEqual([]);
            expect(playback.active).toEqual([]);

            trackStoreState.value = { tracks: [trackFixture('track-a')] };
            const restarted = steadyWindow(playback, 8.9);

            expect(restarted).toHaveLength(2);
            expectStart(restarted[0], { when: 4.45, offset: 0.45, duration: 0.05 });
            expectStart(restarted[1], { when: 4.5, offset: 0, duration: 0.5 });
        });

        it('rejoins an unlooped clip whose tail ends inside the look-ahead', () => {
            const playback = newPlayback();
            trackStoreState.value = { tracks: [trackFixture('track-a')] };
            resolvedParts.value = [compPart(8, 9.05, 0)];
            runWindow(playback, 8, 8.2, 8);
            expectStart(sources[0], { when: 4, offset: 0, duration: 0.525 });

            trackStoreState.value = { tracks: [trackFixture('track-a', { muted: true })] };
            expect(steadyWindow(playback, 8.8)).toEqual([]);
            expect(playback.active).toEqual([]);

            trackStoreState.value = { tracks: [trackFixture('track-a')] };
            const restarted = steadyWindow(playback, 8.9);

            expect(restarted).toHaveLength(1);
            expectStart(restarted[0], { when: 4.45, offset: 0.45, duration: 0.075 });
        });

        it('cuts the owning source and keeps the track return when the muted track record lost its only key', () => {
            const playback = newPlayback();
            const audioTracks = [
                { track: { id: 'track-a' }, parts: [] },
                { track: { id: 'track-b' }, parts: [] },
            ];
            trackStoreState.value = { tracks: [trackFixture('track-a'), trackFixture('track-b')] };
            resolvedParts.byTrack = {
                'track-a': [compPart(8, 9.05, 0, { id: 'clip-a' })],
                'track-b': [compPart(8, 12, 0, { id: 'clip-b' })],
            };
            runWindow(playback, 8, 8.2, 8);
            const original = sources.find(
                (source) => (source as unknown as ScheduledPartSource).scheduledPart?.trackId === 'track-a'
            )!;
            const other = sources.find(
                (source) => (source as unknown as ScheduledPartSource).scheduledPart?.trackId === 'track-b'
            )!;
            const tag = (original as unknown as ScheduledPartSource).scheduledPart!;
            expect(playback.active).toContain(original);
            expect(scheduledAudioPartKeys.scheduledPartMetadataCount(playback.scheduled)).toBe(2);

            // A caller removed this track's only dedup key directly while its
            // source still owns it; the other track keeps the dedup set
            // non-empty so the record is not discarded with the whole set.
            playback.scheduled.delete(tag.scheduledKey);
            trackStoreState.value = { tracks: [trackFixture('track-a', { muted: true }), trackFixture('track-b')] };
            expect(steadyWindow(playback, 8.8)).toEqual([]);
            expectStoppedAt(original, 4.405);
            expect(playback.active).toEqual([other]);
            expect(scheduledAudioPartKeys.peekReenteredTrackIds(playback.scheduled, audioTracks).has('track-a')).toBe(
                true
            );

            trackStoreState.value = { tracks: [trackFixture('track-a'), trackFixture('track-b')] };
            const restarted = steadyWindow(playback, 8.9);

            expect(restarted).toHaveLength(1);
            expectStart(restarted[0], { when: 4.45, offset: 0.45, duration: 0.075 });
            expect(playback.active).toContain(restarted[0]);
            expect(scheduledAudioPartKeys.peekReenteredTrackIds(playback.scheduled, audioTracks).size).toBe(0);
        });
    });

    describe('an only-track pass leaves an unselected absent track alone', () => {
        it('prunes its record without cutting its source or recording a return', () => {
            const playback = newPlayback();
            const audioTracks = [
                { track: { id: 'track-a' }, parts: [] },
                { track: { id: 'track-b' }, parts: [] },
            ];
            trackStoreState.value = { tracks: [trackFixture('track-a'), trackFixture('track-b')] };
            resolvedParts.byTrack = {
                'track-a': [compPart(8, 12, 0, { id: 'clip-a' })],
                'track-b': [compPart(8, 12, 0, { id: 'clip-b' })],
            };
            runWindow(playback, 8, 8.2, 8);
            const unselected = sources.find(
                (source) => (source as unknown as ScheduledPartSource).scheduledPart?.trackId === 'track-a'
            )!;
            const tag = (unselected as unknown as ScheduledPartSource).scheduledPart!;
            playback.scheduled.delete(tag.scheduledKey);
            expect(scheduledAudioPartKeys.scheduledPartMetadataCount(playback.scheduled)).toBe(2);

            audioClock.seconds = 4.4;
            scheduleAudioClips(
                9,
                9.2,
                8.8,
                playback.scheduled,
                new Set(),
                playback.active,
                playback.transport,
                undefined,
                { onlyTrackId: 'track-b' }
            );

            expect(unselected.stop).not.toHaveBeenCalled();
            expect(playback.active).toContain(unselected);
            expect(scheduledAudioPartKeys.scheduledPartMetadataCount(playback.scheduled)).toBe(1);
            expect(scheduledAudioPartKeys.peekReenteredTrackIds(playback.scheduled, audioTracks).size).toBe(0);
        });
    });

    describe('a pending track return is consumed only by a sounding source', () => {
        const audioTracks = [{ track: { id: 'track-a' }, parts: [] }];

        it.each(['muted', 'unavailable'] as const)(
            'keeps the return through an unmute pass whose part is %s and rejoins the short tail later',
            (silent) => {
                const playback = newPlayback();
                trackStoreState.value = { tracks: [trackFixture('track-a')] };
                resolvedParts.value = [compPart(8, 9.05, 0)];
                runWindow(playback, 8, 8.2, 8);
                expectStart(sources[0], { when: 4, offset: 0, duration: 0.525 });

                trackStoreState.value = { tracks: [trackFixture('track-a', { muted: true })] };
                expect(steadyWindow(playback, 8.8)).toEqual([]);
                expect(playback.active).toEqual([]);

                trackStoreState.value = { tracks: [trackFixture('track-a')] };
                if (silent === 'muted') {
                    resolvedParts.value = [compPart(8, 9.05, 0, { muted: true })];
                } else {
                    resolvedParts.value = [compPart(8, 9.05, 0, { audioBufferId: 'missing-buffer' })];
                }
                expect(steadyWindow(playback, 8.9)).toEqual([]);

                resolvedParts.value = [compPart(8, 9.05, 0)];
                const restarted = steadyWindow(playback, 8.9);

                expect(restarted).toHaveLength(1);
                expectStart(restarted[0], { when: 4.45, offset: 0.45, duration: 0.075 });
                expect(scheduledAudioPartKeys.peekReenteredTrackIds(playback.scheduled, audioTracks).size).toBe(0);
            }
        );

        it('consumes the return without re-emitting when an unchanged part already sounds', () => {
            const playback = newPlayback();
            trackStoreState.value = { tracks: [trackFixture('track-a')] };
            resolvedParts.value = [compPart(8, 12, 0, { id: 'protected' })];
            runWindow(playback, 8, 8.2, 8);
            const sounding = sources[0]!;
            const tag = (sounding as unknown as ScheduledPartSource).scheduledPart!;
            (sounding as unknown as ScheduledPartSource).scheduledStopTime = 4.5;
            (sounding as unknown as ScheduledPartSource).scheduledMediaOwnerStopTime = 4.5;

            trackStoreState.value = { tracks: [trackFixture('track-a', { muted: true })] };
            runWindow(playback, 8.2, 8.4, 8.2, 4.2);
            expect(sounding.stop).not.toHaveBeenCalled();
            expect(playback.scheduled.has(tag.scheduledKey)).toBe(true);
            expect(scheduledAudioPartKeys.peekReenteredTrackIds(playback.scheduled, audioTracks).has('track-a')).toBe(
                true
            );

            trackStoreState.value = { tracks: [trackFixture('track-a')] };
            const before = sources.length;
            runWindow(playback, 8.2, 8.4, 8.3, 4.3);

            expect(sources.slice(before)).toEqual([]);
            expect(playback.active).toContain(sounding);
            expect(playback.scheduled.has(tag.scheduledKey)).toBe(true);
            expect(scheduledAudioPartKeys.peekReenteredTrackIds(playback.scheduled, audioTracks).size).toBe(0);
        });

        it('releases pending returns when the dedup set is cleared or scheduling is disposed', () => {
            const pendingReturn = () => {
                const playback = newPlayback();
                trackStoreState.value = { tracks: [trackFixture('track-a')] };
                resolvedParts.value = [compPart(8, 12, 0)];
                runWindow(playback, 8, 8.2, 8);
                trackStoreState.value = { tracks: [trackFixture('track-a', { muted: true })] };
                expect(steadyWindow(playback, 8.8)).toEqual([]);
                expect(
                    scheduledAudioPartKeys.peekReenteredTrackIds(playback.scheduled, audioTracks).has('track-a')
                ).toBe(true);
                return playback;
            };

            const cleared = pendingReturn();
            cleared.scheduled.clear();
            scheduledAudioPartKeys.clearScheduledPartMetadata(cleared.scheduled);
            expect(scheduledAudioPartKeys.peekReenteredTrackIds(cleared.scheduled, audioTracks).size).toBe(0);

            const disposed = pendingReturn();
            disposeAudioClipScheduling();
            expect(scheduledAudioPartKeys.peekReenteredTrackIds(disposed.scheduled, audioTracks).size).toBe(0);
        });
    });

    describe('without a cut the window rules alone decide what joins', () => {
        it('does not pull a never-emitted part forward to the playhead', () => {
            const playback = newPlayback();
            const otherClip = compPart(9.8, 10, 6, { id: 'clip-2', audioBufferId: 'buf-2' });
            resolvedParts.value = [compPart(8, 9.6, 0), otherClip];
            runWindow(playback, 8, 8.2, 8);

            // The other clip's buffer finishes decoding in a pass with no edit;
            // what is left of it lies before the window, so it stays silent.
            const original = getCachedAudioBuffer({ bufferId: 'buf-1' });
            const decoded = { duration: 20 } as AudioBuffer;
            vi.mocked(getCachedAudioBuffer).mockImplementation(({ bufferId }) =>
                bufferId === 'buf-1' ? original : decoded
            );

            expect(steadyWindow(playback, 9.9)).toEqual([]);
        });

        it('does not pull a never-emitted part forward when a retired part is muted after onended', () => {
            const playback = newPlayback();
            const otherClip = compPart(9.8, 10, 6, { id: 'clip-2', audioBufferId: 'buf-2' });
            resolvedParts.value = [compPart(8, 9.6, 0), otherClip];
            runWindow(playback, 8, 8.2, 8);
            expect(sources).toHaveLength(1);
            sources[0]!.onended?.();

            const original = getCachedAudioBuffer({ bufferId: 'buf-1' });
            const decoded = { duration: 20 } as AudioBuffer;
            vi.mocked(getCachedAudioBuffer).mockImplementation(({ bufferId }) =>
                bufferId === 'buf-1' ? original : decoded
            );
            resolvedParts.value = [compPart(8, 9.6, 0, { muted: true }), otherClip];

            expect(steadyWindow(playback, 9.9)).toEqual([]);
        });

        it("does not pull a decoded unrelated clip forward when the retired part's cached buffer is null", () => {
            const playback = newPlayback();
            const otherClip = compPart(9.8, 10, 6, { id: 'clip-2', audioBufferId: 'buf-2' });
            resolvedParts.value = [compPart(8, 9.6, 0), otherClip];
            runWindow(playback, 8, 8.2, 8);
            expect(sources).toHaveLength(1);
            sources[0]!.onended?.();

            const decoded = { duration: 20 } as AudioBuffer;
            vi.mocked(getCachedAudioBuffer).mockImplementation(({ bufferId }) =>
                bufferId === 'buf-2' ? decoded : null
            );
            resolvedParts.value = [compPart(8, 9.6, 0, { gain: 0.5 }), otherClip];

            expect(steadyWindow(playback, 9.9)).toEqual([]);
        });

        it('does not pull a decoded part ending before the retired span forward to the playhead', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(10, 12, 0)];
            runWindow(playback, 9.8, 10.2, 9.8);
            expectStart(sources[0], { when: 5, offset: 0, duration: 1 });
            sources[0]!.onended?.();

            const decoded = { duration: 20 } as AudioBuffer;
            vi.mocked(getCachedAudioBuffer).mockImplementation(({ bufferId }) =>
                bufferId === 'buf-2' ? decoded : null
            );
            const beforeClip = compPart(9.86, 10, 0, { id: 'clip-2', audioBufferId: 'buf-2' });
            resolvedParts.value = [compPart(10, 12, 0, { gain: 0.5 }), beforeClip];

            expect(steadyWindow(playback, 9.9)).toEqual([]);
        });

        it('rejoins a decoded part that overlaps the retired span after the old source ended', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(10, 12, 0)];
            runWindow(playback, 9.8, 10.2, 9.8);
            expectStart(sources[0], { when: 5, offset: 0, duration: 1 });
            sources[0]!.onended?.();

            const decoded = { duration: 20 } as AudioBuffer;
            vi.mocked(getCachedAudioBuffer).mockImplementation(({ bufferId }) =>
                bufferId === 'buf-2' ? decoded : null
            );
            const overlappingClip = compPart(9.86, 10.05, 0, { id: 'clip-2', audioBufferId: 'buf-2' });
            resolvedParts.value = [compPart(10, 12, 0, { gain: 0.5 }), overlappingClip];

            const restarted = steadyWindow(playback, 9.9);

            expect(restarted).toHaveLength(1);
            expectStart(restarted[0], { when: 4.95, offset: 0.02, duration: 0.075 });
        });
    });

    describe('a cut that is reversed re-emits the restored part once', () => {
        it('re-emits a part unmuted after a mute cut it', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 0)];
            runWindow(playback, 8, 8.2, 8);
            resolvedParts.value = [compPart(8, 12, 0, { muted: true })];
            expect(steadyWindow(playback, 8.2)).toEqual([]);

            resolvedParts.value = [compPart(8, 12, 0)];
            const restored = steadyWindow(playback, 8.4);

            expect(restored).toHaveLength(1);
            expectStart(restored[0], { when: 4.2, offset: 0.2, duration: 1.8 });
            expect(steadyWindow(playback, 8.6)).toEqual([]);
        });

        it('re-emits the original take swiped back after a swap', () => {
            const playback = newPlayback();
            resolvedParts.value = [compPart(8, 12, 6)];
            runWindow(playback, 8, 8.2, 8);
            resolvedParts.value = [compPart(8, 12, 10)];
            const swapped = steadyWindow(playback, 8.2);
            expect(swapped).toHaveLength(1);

            resolvedParts.value = [compPart(8, 12, 6)];
            const restored = steadyWindow(playback, 8.4);

            expectStoppedAt(swapped[0]!, 4.205);
            expect(restored).toHaveLength(1);
            expectStart(restored[0], { when: 4.2, offset: 3.2, duration: 1.8 });
            expect(steadyWindow(playback, 8.6)).toEqual([]);
        });

        it('re-emits every restored loop iteration after a looped programme edit is reverted', () => {
            const playback = newPlayback();
            const programme = (gain: number) => compPart(8, 12, 0, { loopEnabled: true, loopLength: 1, gain });
            resolvedParts.value = [programme(1)];
            runWindow(playback, 8, 10, 8);
            expect(sources).toHaveLength(2);
            for (const source of sources) {
                source.onended?.();
            }

            resolvedParts.value = [programme(0.5)];
            const edited = steadyWindow(playback, 8.2);
            expect(edited).toHaveLength(1);
            expectStart(edited[0], { when: 4.1, offset: 0.1, duration: 0.4 });

            resolvedParts.value = [programme(1)];
            const beforeRestored = sources.length;
            runWindow(playback, 8.4, 10.2, 8.2);
            const restored = sources.slice(beforeRestored);

            expect(restored).toHaveLength(3);
            expectStart(restored[0], { when: 4.1, offset: 0.1, duration: 0.4 });
            expectStart(restored[1], { when: 4.5, offset: 0, duration: 0.5 });
            expectStart(restored[2], { when: 5, offset: 0, duration: 0.5 });
        });
    });

    describe('a floored wrap-handover window keeps its cut replacement at the window start', () => {
        it('starts the replacement at the handover window content instead of the negative-phase playhead', () => {
            const playback = newPlayback({ ...defaultTransportState, isLooping: true, loopStart: 4, loopEnd: 12 });
            resolvedParts.value = [compPart(0, 16, 0)];
            vi.mocked(getCompensationDelay).mockReturnValue(0.25);
            audioClock.seconds = 10;

            // The scheduled-seam tick floors its window to loopStart while the
            // playhead is still negative-phase before it.
            scheduleAudioClips(4, 12, 3.8, playback.scheduled, new Set(), playback.active, playback.transport);
            expect(sources).toHaveLength(1);
            expectStart(sources[0], { when: 10.35, offset: 2, duration: 6 });

            // The next tick is the handover: the playhead is still before
            // loopStart and the window opens at the incoming pass's high-water
            // mark (4.05), where a join only floors to the window start.
            schedulerSession.pendingSeam = {
                seamAudioTime: 10.1,
                destinationBeat: 4,
                endBeat: 12,
                anchorAudioTime: 9.9,
                anchorPosition: 11.8,
            };
            schedulerSession.lastLoopSeamAudioTime = 10.1;

            // The edit cuts the active source; the replacement must still floor
            // to the window start rather than rewind to the wrapped playhead.
            resolvedParts.value = [compPart(0, 16, 0, { gain: 0.5 })];
            scheduleAudioClips(4.05, 4.1, 3.9, playback.scheduled, new Set(), playback.active, playback.transport);

            expect(sources).toHaveLength(2);
            expectStart(sources[1], { when: 10.325, offset: 2.025, duration: 5.975 });
        });
    });

    describe('a floored wrap-handover window keeps a pending track return at the window start', () => {
        it('does not rejoin a returned clip to the negative-phase playhead', () => {
            const playback = newPlayback();
            const audioTracks = [{ track: { id: 'track-a' }, parts: [] }];
            trackStoreState.value = { tracks: [trackFixture('track-a')] };
            resolvedParts.value = [compPart(0, 16, 0)];
            runWindow(playback, 8, 8.2, 8);
            expect(sources).toHaveLength(1);

            // Muting retires the source and records the pending return.
            trackStoreState.value = { tracks: [trackFixture('track-a', { muted: true })] };
            expect(steadyWindow(playback, 8.8)).toEqual([]);
            expect(playback.active).toEqual([]);
            expect(scheduledAudioPartKeys.peekReenteredTrackIds(playback.scheduled, audioTracks).has('track-a')).toBe(
                true
            );

            // The unmute lands on a wrap-handover tick: the playhead is
            // negative-phase below loopStart and the window opens ahead of it.
            playback.transport = { ...defaultTransportState, isLooping: true, loopStart: 4, loopEnd: 12 };
            vi.mocked(getCompensationDelay).mockReturnValue(0.25);
            audioClock.seconds = 10;
            schedulerSession.pendingSeam = {
                seamAudioTime: 10.1,
                destinationBeat: 4,
                endBeat: 12,
                anchorAudioTime: 9.9,
                anchorPosition: 11.8,
            };
            schedulerSession.lastLoopSeamAudioTime = 10.1;
            trackStoreState.value = { tracks: [trackFixture('track-a')] };

            const before = sources.length;
            scheduleAudioClips(4.05, 4.1, 3.9, playback.scheduled, new Set(), playback.active, playback.transport);
            const returned = sources.slice(before);

            expect(returned).toHaveLength(1);
            expectStart(returned[0], { when: 10.325, offset: 2.025, duration: 5.975 });
            expect(playback.active).toContain(returned[0]);
            expect(scheduledAudioPartKeys.peekReenteredTrackIds(playback.scheduled, audioTracks).size).toBe(0);
        });
    });
});
