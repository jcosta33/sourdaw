import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveClipsWithComping } from '#/modules/Arrangement/useCases';
import {
    createBufferSource,
    ensureTrackStrip,
    getAudioContext,
    getCachedAudioBuffer,
    getCurrentTime,
} from '#/modules/AudioEngine/useCases';

import { defaultTransportState } from '../../../models/TransportState';
import { schedulerSession } from '../../playheadScheduler/schedulerSession';
import { disposeAudioClipScheduling } from '../disposeAudioClipScheduling';
import { scheduleAudioClips } from '../scheduleAudioClips';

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
vi.mock('../../../stores/tempoMapStore', () => ({ tempoMapStore: { value: { changes: [] } } }));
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
vi.mock('#/modules/Arrangement/useCases', () => ({
    resolveClipsWithComping: vi.fn(() => []),
    collaborationAssetTransfer: {
        read: () => ({ isSessionActive: () => false, current: () => null }),
    },
}));
vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));
vi.mock('../scheduleFrozenTrack', () => ({
    scheduleFrozenTrack: vi.fn(() => false),
}));

type StartFn = (when: number, offset: number, duration: number) => void;

type FadedClip = {
    startBeat: number;
    endBeat: number;
    loopLengthBeats: number;
    fadeInBeats: number;
    fadeOutBeats: number;
};

/** A fade node that records its ramps in plain arrays: a sweep creating a `vi.fn` per node runs out of memory. */
function recordingGain() {
    const ramps: Array<{ gain: number; time: number }> = [];
    const events: Array<{ kind: 'set' | 'linear'; gain: number; time: number }> = [];
    const ignore = () => {};
    return {
        ramps,
        events,
        connect: ignore,
        disconnect: ignore,
        gain: {
            value: 1,
            cancelScheduledValues: ignore,
            setValueAtTime: (gain: number, time: number) => {
                events.push({ kind: 'set', gain, time });
            },
            exponentialRampToValueAtTime: ignore,
            linearRampToValueAtTime: (gain: number, time: number) => {
                ramps.push({ gain, time });
                events.push({ kind: 'linear', gain, time });
            },
        },
    };
}

type StartedSource = { duration: number; fadeGain: ReturnType<typeof recordingGain> | null };

function loopedAudioClip({ startBeat, endBeat, loopLengthBeats, fadeInBeats, fadeOutBeats }: FadedClip) {
    return {
        id: 'clip-1',
        trackId: 'track-1',
        name: 'Clip 1',
        color: '',
        locked: false,
        type: 'audio' as const,
        muted: false,
        audioBufferId: 'buf-1',
        regionStartBeat: startBeat,
        regionEndBeat: endBeat,
        sourceStartBeat: startBeat,
        startBeat,
        endBeat,
        stretchMode: 'off' as const,
        stretchRatio: 1,
        loopEnabled: true,
        loopLength: loopLengthBeats,
        audioOffsetSeconds: 0.25,
        fadeInBeats,
        fadeOutBeats,
        gain: 1,
    };
}

/**
 * Plays the clip as a rolling transport does: abutting quarter-beat windows, each opened a quarter beat
 * ahead of the playhead, at 120 BPM so the audio clock reads half the beat.
 */
function rollThroughClip(clip: FadedClip) {
    vi.clearAllMocks();
    disposeAudioClipScheduling();
    const sources: StartedSource[] = [];
    vi.mocked(createBufferSource).mockImplementation(() => {
        const record: StartedSource = { duration: 0, fadeGain: null };
        sources.push(record);
        return {
            buffer: null,
            playbackRate: { value: 1 },
            connect: (node: ReturnType<typeof recordingGain>) => {
                record.fadeGain = node;
            },
            start: (_when: number, _offset: number, duration: number) => {
                record.duration = duration;
            },
            onended: null,
        } as unknown as AudioBufferSourceNode;
    });
    const strip = { gainNode: recordingGain() } as unknown as ReturnType<typeof ensureTrackStrip>;
    vi.mocked(ensureTrackStrip).mockImplementation(() => strip);
    const context = { currentTime: 0, createGain: recordingGain } as unknown as ReturnType<typeof getAudioContext>;
    vi.mocked(getAudioContext).mockImplementation(() => context);
    vi.mocked(getCachedAudioBuffer).mockReturnValue({ duration: 10 } as AudioBuffer);
    vi.mocked(resolveClipsWithComping).mockReturnValue([loopedAudioClip(clip)]);
    trackStoreState.value = {
        tracks: [
            {
                id: 'track-1',
                kind: 'audio',
                muted: false,
                clips: [],
                freezeState: { status: 'active', frozenBufferId: null },
            },
        ],
    };

    const windowBeats = 0.25;
    const scheduled = new Set<string>();
    const activeSources: AudioBufferSourceNode[] = [];
    const windowCount = Math.ceil((clip.endBeat - clip.startBeat) / windowBeats) + 2;
    for (let index = 0; index < windowCount; index++) {
        const fromBeat = clip.startBeat + index * windowBeats;
        let playheadBeat = fromBeat;
        if (index > 0) {
            playheadBeat = fromBeat - windowBeats;
        }
        vi.mocked(getCurrentTime).mockReturnValue(playheadBeat / 2);
        scheduleAudioClips(
            fromBeat,
            fromBeat + windowBeats,
            playheadBeat,
            scheduled,
            new Set(),
            activeSources,
            defaultTransportState
        );
    }
    return sources;
}

/** What the started sources say about passes and fade-outs. */
function readFades(clip: FadedClip) {
    const sources = rollThroughClip(clip);
    const endSec = clip.endBeat / 2;
    const rampsToSilence = sources.map((source) => (source.fadeGain?.ramps ?? []).filter((ramp) => ramp.gain === 0));
    return {
        sources: sources.length,
        audible: sources.filter((source) => source.duration > 1e-6).length,
        fadedOut: rampsToSilence.flatMap((ramps, index) => (ramps.length > 0 ? [index] : [])),
        endsAtClipEnd: rampsToSilence.flat().every((ramp) => Math.abs(ramp.time - endSec) < 1e-9),
    };
}

function expectedFades(passCount: number) {
    return { sources: passCount, audible: passCount, fadedOut: [passCount - 1], endsAtClipEnd: true };
}

describe('scheduleAudioClips fades on a looped clip', () => {
    beforeEach(() => {
        schedulerSession.pendingSeam = null;
        schedulerSession.lastLoopSeamAudioTime = null;
    });

    afterEach(() => {
        vi.mocked(getCurrentTime).mockReturnValue(0);
    });

    it('keeps a drawn release continuous across repeat sources', () => {
        const sources = rollThroughClip({
            startBeat: 0,
            endBeat: 9,
            loopLengthBeats: 4,
            fadeInBeats: 0,
            fadeOutBeats: 2,
        });
        expect(sources).toHaveLength(3);
        const outgoing = sources[1]!.fadeGain!.events;
        const incoming = sources[2]!.fadeGain!.events;

        expect(outgoing).toContainEqual({ kind: 'set', gain: 1, time: 3.5 });
        expect(outgoing).toContainEqual({ kind: 'linear', gain: 0.5, time: 4 });
        expect(incoming[0]).toEqual({ kind: 'set', gain: 0.5, time: 4 });
        expect(incoming).toContainEqual({ kind: 'linear', gain: 0, time: 4.5 });
    });

    it('keeps a drawn attack continuous and retains the actual clip-end micro-fade', () => {
        const sources = rollThroughClip({
            startBeat: 0,
            endBeat: 9,
            loopLengthBeats: 4,
            fadeInBeats: 4.5,
            fadeOutBeats: 0,
        });
        expect(sources).toHaveLength(3);
        const outgoing = sources[0]!.fadeGain!.events;
        const incoming = sources[1]!.fadeGain!.events;
        expect(outgoing.at(-1)?.kind).toBe('linear');
        expect(outgoing.at(-1)?.time).toBe(2);
        expect(outgoing.at(-1)?.gain).toBeCloseTo(8 / 9, 10);
        expect(incoming[0]?.kind).toBe('set');
        expect(incoming[0]?.time).toBe(2);
        expect(incoming[0]?.gain).toBeCloseTo(8 / 9, 10);
        expect(incoming).toContainEqual({ kind: 'linear', gain: 1, time: 2.25 });
        expect(sources[2]!.fadeGain!.events).toContainEqual({ kind: 'linear', gain: 0, time: 4.5 });
    });

    it('keeps a contained release and the clip-head micro-fade', () => {
        const sources = rollThroughClip({
            startBeat: 0,
            endBeat: 9,
            loopLengthBeats: 4,
            fadeInBeats: 0,
            fadeOutBeats: 0.75,
        });
        expect(sources[0]!.fadeGain!.events).toContainEqual({ kind: 'linear', gain: 1, time: 0.003 });
        expect(sources[2]!.fadeGain!.events).toContainEqual({ kind: 'set', gain: 1, time: 4.25 });
        expect(sources[2]!.fadeGain!.events).toContainEqual({ kind: 'linear', gain: 0, time: 4.5 });
    });

    it('fades out the sixth and last pass of a clip 0 to 10 looping every five thirds of a beat', () => {
        const clip = { startBeat: 0, endBeat: 10, loopLengthBeats: 5 * (1 / 3), fadeInBeats: 0, fadeOutBeats: 1 };

        expect(readFades(clip)).toEqual(expectedFades(6));
    });

    const grids = [
        { grid: '1/3', step: 1 / 3 },
        { grid: '1/6', step: 1 / 6 },
        { grid: '1/5', step: 1 / 5 },
    ];
    const cases = grids.flatMap((grid) =>
        [0, 10_000].flatMap((offsetBeats) =>
            [0, 0.5].flatMap((fadeInBeats) =>
                [1, 0].map((fadeOutBeats) => ({ ...grid, offsetBeats, fadeInBeats, fadeOutBeats }))
            )
        )
    );

    it.each(cases)(
        'ramps only the last pass to silence on the $grid grid at beat $offsetBeats, fade in $fadeInBeats, out $fadeOutBeats',
        ({ step, offsetBeats, fadeInBeats, fadeOutBeats }) => {
            const mismatches: unknown[] = [];
            for (let startStep = 0; startStep < 3; startStep++) {
                for (const loopSteps of [2, 5]) {
                    for (let durationSteps = loopSteps + 1; durationSteps <= 22; durationSteps++) {
                        const passCount = Math.ceil(durationSteps / loopSteps);
                        const read = readFades({
                            startBeat: offsetBeats + startStep * step,
                            endBeat: offsetBeats + (startStep + durationSteps) * step,
                            loopLengthBeats: loopSteps * step,
                            fadeInBeats,
                            fadeOutBeats,
                        });
                        if (JSON.stringify(read) !== JSON.stringify(expectedFades(passCount))) {
                            mismatches.push({ startStep, loopSteps, durationSteps, read });
                        }
                    }
                }
            }
            expect(mismatches).toEqual([]);
        }
    );

    it('fades out a real short last pass of a 1.25-beat loop', () => {
        const clip = { startBeat: 0, endBeat: 5.25, loopLengthBeats: 1.25, fadeInBeats: 0, fadeOutBeats: 1 };

        expect(readFades(clip)).toEqual(expectedFades(5));
    });
});

describe('scheduleAudioClips across many loop passes', () => {
    const passNumbers = Array.from({ length: 24 }, (_, pass) => pass);

    beforeEach(() => {
        vi.clearAllMocks();
        schedulerSession.pendingSeam = null;
        schedulerSession.lastLoopSeamAudioTime = null;
        disposeAudioClipScheduling();
    });

    it.each([
        { length: '2/3', loopLengthBeats: 2 / 3, startBeat: 8 },
        { length: '2/3', loopLengthBeats: 2 / 3, startBeat: 0 },
        { length: '0.75', loopLengthBeats: 0.75, startBeat: 8 },
    ])('starts one source for every $length-beat pass, clip at beat $startBeat', ({ loopLengthBeats, startBeat }) => {
        const start = vi.fn<StartFn>();
        vi.mocked(createBufferSource).mockImplementation(
            () =>
                ({
                    buffer: null,
                    playbackRate: { value: 1 },
                    connect: vi.fn(),
                    start,
                    onended: null,
                }) as unknown as AudioBufferSourceNode
        );
        vi.mocked(getCachedAudioBuffer).mockReturnValue({ duration: 10 } as AudioBuffer);
        const endBeat = startBeat + passNumbers.length * loopLengthBeats;
        vi.mocked(resolveClipsWithComping).mockReturnValue([
            {
                id: 'clip-1',
                trackId: 'track-1',
                name: 'Clip 1',
                color: '',
                locked: false,
                type: 'audio',
                muted: false,
                audioBufferId: 'buf-1',
                regionStartBeat: startBeat,
                regionEndBeat: endBeat,
                sourceStartBeat: startBeat,
                startBeat,
                endBeat,
                stretchMode: 'off',
                stretchRatio: 1,
                loopEnabled: true,
                loopLength: loopLengthBeats,
                audioOffsetSeconds: 0.25,
                fadeInBeats: 0,
                fadeOutBeats: 0,
                gain: 1,
            },
        ]);
        trackStoreState.value = {
            tracks: [
                {
                    id: 'track-1',
                    kind: 'audio',
                    muted: false,
                    clips: [],
                    freezeState: { status: 'active', frozenBufferId: null },
                },
            ],
        };

        scheduleAudioClips(0, 32, 0, new Set(), new Set(), [], defaultTransportState);

        const passSeconds = (pass: number) => (startBeat + pass * loopLengthBeats) / 2;
        const starts = start.mock.calls;
        const audible = starts.filter(([, , duration]) => duration >= 1e-6);
        const silentPasses = passNumbers.filter(
            (pass) => !audible.some(([when]) => Math.abs(when - passSeconds(pass)) < 1e-9)
        );
        expect(silentPasses).toEqual([]);
        expect(starts.length - audible.length).toBe(0);
        expect(starts).toEqual(
            passNumbers.map((pass) => [
                expect.closeTo(passSeconds(pass), 9),
                expect.closeTo(0.25, 9),
                expect.closeTo(loopLengthBeats / 2, 9),
            ])
        );
    });
});
