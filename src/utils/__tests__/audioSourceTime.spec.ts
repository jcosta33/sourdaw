import { describe, expect, it } from 'vitest';

import {
    coalesceInitialAudioPassSegments,
    getAudioSourcePositionSeconds,
    getAudioTimelineElapsedSeconds,
    resolveAudioSourceOffsetSeconds,
    projectAudioLoopPassSegments,
    projectAudioPlaybackPassSegments,
    resolveAudioLoopStartSeconds,
    captureAudioSourceState,
    resolveAudioTakeSource,
    projectAudioLoopPassAnchoredSegments,
    audioSourceSnapshotAtBeat,
} from '../audioSourceTime';
import { CLIP_LOOP_WINDOW_BEAT_TOLERANCE } from '../clipLoopOrigin';

describe('audio take clock admission', () => {
    const clip = { startBeat: 3.3, audioOffsetBeats: 0.1 };
    const timeline = {
        secondsAtBeat: (beat: number) => (beat * 60) / 140,
        beatAtSeconds: (seconds: number) => (seconds * 140) / 60,
        tempoAtBeat: () => 140,
    };

    it.each([{}, { sourceOffsetBeats: 0 }, { sourceOffsetBeats: 0.25 }])(
        'leaves beat-only input to the legacy arithmetic without promoting a read %j',
        (take) => {
            expect(resolveAudioTakeSource(take, clip, timeline)).toBeNull();
        }
    );

    it('keeps canonical clip zero authoritative over legacy clip beats', () => {
        const media = resolveAudioTakeSource({}, { ...clip, audioOffsetSeconds: 0 }, timeline);
        expect(media).not.toBeNull();
        if (!media || 'status' in media) {
            throw new Error('Expected canonical media');
        }
        expect(media.offsetSecondsAt(clip.startBeat)).toBe(0);
    });

    it('keeps canonical take depth zero authoritative over legacy take beats', () => {
        const media = resolveAudioTakeSource(
            { sourceOffsetBeats: 8, sourceOffsetSeconds: 0 },
            { ...clip, audioOffsetSeconds: 0 },
            timeline
        );
        expect(media).not.toBeNull();
        if (!media || 'status' in media) {
            throw new Error('Expected canonical media');
        }
        expect(media.offsetSecondsAt(clip.startBeat)).toBe(0);
    });

    it.each([
        { audioOffsetSeconds: Number.NaN },
        { audioUnwrappedOffsetSeconds: 0 },
        { audioLoopStartSeconds: 0 },
        { audioLoopPassEntrySeconds: 0 },
        { audioLoopPassOriginBeat: 0 },
    ])('does not reinterpret malformed or orphan modern clip fields as legacy %j', (fields) => {
        expect(resolveAudioTakeSource({}, { ...clip, ...fields }, timeline)).toEqual({ status: 'invalid' });
    });

    it.each([{ sourceOffsetSeconds: Number.NaN }, { passOriginBeat: 0 }, { passSourceEndSeconds: 2 }])(
        'does not reinterpret malformed or orphan modern take fields as legacy %j',
        (take) => {
            expect(resolveAudioTakeSource(take, clip, timeline)).toEqual({ status: 'invalid' });
        }
    );

    it('keeps an old placed pass on its existing physical placement algorithm until its basis is captured', () => {
        expect(
            resolveAudioTakeSource({ sourceOffsetBeats: 0, passAnchorSeconds: 1, passDepthSeconds: 2 }, clip, timeline)
        ).toBeNull();
    });

    it('rejects an orphan original pass basis instead of falling back to legacy placed media', () => {
        expect(
            resolveAudioTakeSource(
                { sourceOffsetBeats: 0, passAnchorSeconds: 1, passDepthSeconds: 2, passOriginBeat: 0 },
                clip,
                timeline
            )
        ).toEqual({ status: 'invalid' });
    });
});

describe('resolveAudioSourceOffsetSeconds', () => {
    it('prefers canonical zero over a nonzero legacy offset', () => {
        expect(resolveAudioSourceOffsetSeconds({ audioOffsetSeconds: 0, audioOffsetBeats: 12 }, 90)).toBe(0);
    });

    it('keeps a signed canonical entry independent of the legacy offset and tempo', () => {
        const offset = { audioOffsetSeconds: -2, audioOffsetBeats: 12 };
        expect(resolveAudioSourceOffsetSeconds(offset, 90)).toBe(-2);
        expect(resolveAudioSourceOffsetSeconds(offset, 60)).toBe(-2);
    });

    it.each([
        { tempo: 90, beats: 3, seconds: 2 },
        { tempo: 60, beats: 3, seconds: 3 },
        { tempo: 90, beats: -3, seconds: -2 },
    ])('reads legacy $beats beats at the clip-start tempo $tempo', ({ tempo, beats, seconds }) => {
        expect(resolveAudioSourceOffsetSeconds({ audioOffsetBeats: beats }, tempo)).toBe(seconds);
    });

    it('defaults a missing offset to source sample zero', () => {
        expect(resolveAudioSourceOffsetSeconds({}, 90)).toBe(0);
    });

    it('preserves a finite legacy offset when seconds per beat is one', () => {
        expect(resolveAudioSourceOffsetSeconds({ audioOffsetBeats: Number.MAX_VALUE }, 60)).toBe(Number.MAX_VALUE);
    });

    it.each([0, -60, Number.NaN, Number.POSITIVE_INFINITY])(
        'preserves the legacy no-offset fallback for an invalid clip-start tempo %s',
        (tempo) => {
            expect(resolveAudioSourceOffsetSeconds({ audioOffsetBeats: 3 }, tempo)).toBe(0);
        }
    );
});

describe('audio source and timeline seconds', () => {
    it('retains signed source positions across silent lead-in at double speed', () => {
        expect(getAudioSourcePositionSeconds(-2, 0, 2)).toBe(-2);
        expect(getAudioSourcePositionSeconds(-2, 0.5, 2)).toBe(-1);
        expect(getAudioTimelineElapsedSeconds(-2, 0, 2)).toBe(1);
        expect(getAudioSourcePositionSeconds(-2, 1, 2)).toBe(0);
    });

    it('advances source time over a caller-integrated internal tempo change', () => {
        // Beats 8..14 at 120 BPM take 3 seconds; beats 14..16 at 60 take 2.
        const elapsedTimelineSeconds = 5;
        const sourcePositionSeconds = getAudioSourcePositionSeconds(1.25, elapsedTimelineSeconds, 1.5);
        expect(sourcePositionSeconds).toBe(8.75);
        expect(sourcePositionSeconds - getAudioSourcePositionSeconds(1.25, 0, 1.5)).toBe(7.5);
        expect(getAudioTimelineElapsedSeconds(1.25, sourcePositionSeconds, 1.5)).toBe(5);
    });

    it('preserves a reversed elapsed span rather than clamping it', () => {
        // The same tempo-map interval traversed from beat 16 back to beat 8.
        const sourcePositionSeconds = getAudioSourcePositionSeconds(1.25, -5, 1.5);
        expect(sourcePositionSeconds).toBe(-6.25);
        expect(getAudioTimelineElapsedSeconds(1.25, sourcePositionSeconds, 1.5)).toBe(-5);
    });

    it.each([
        { ratio: 0, sourcePosition: 1.04 },
        { ratio: -2, sourcePosition: 1.04 },
        { ratio: 2, sourcePosition: 9 },
        { ratio: 1000, sourcePosition: 401 },
    ])('uses the shared stretch bound for forward and inverse ratio $ratio', ({ ratio, sourcePosition }) => {
        expect(getAudioSourcePositionSeconds(1, 4, ratio)).toBeCloseTo(sourcePosition, 12);
        expect(getAudioTimelineElapsedSeconds(1, sourcePosition, ratio)).toBeCloseTo(4, 12);
    });
});

describe('canonical loop source boundary', () => {
    it.each([1, 5, 17])('captures the actual legacy repeat head after advance %s', (startBeat) => {
        expect(
            captureAudioSourceState(
                { startBeat, loopOriginBeat: 0, loopEnabled: true, audioOffsetBeats: startBeat },
                4,
                120
            )
        ).toEqual({
            audioOffsetSeconds: 0.5,
            audioUnwrappedOffsetSeconds: startBeat / 2,
            audioLoopStartSeconds: 0,
            audioLoopPassEntrySeconds: 0.5,
            audioLoopPassOriginBeat: startBeat,
        });
    });

    it.each([0, -1, 7])('admits partial canonical entry %s as a fresh source region', (entry) => {
        expect(
            captureAudioSourceState(
                { startBeat: 6, loopOriginBeat: 1, loopEnabled: true, audioOffsetBeats: 99, audioOffsetSeconds: entry },
                4,
                45
            )
        ).toEqual({
            audioOffsetSeconds: entry,
            audioUnwrappedOffsetSeconds: entry,
            audioLoopStartSeconds: entry,
            audioLoopPassEntrySeconds: entry,
            audioLoopPassOriginBeat: 6,
        });
    });

    it.each([
        { audioLoopStartSeconds: 0 },
        { audioLoopPassEntrySeconds: 0 },
        { audioLoopPassOriginBeat: 0 },
        { audioOffsetSeconds: 0, audioLoopPassEntrySeconds: Number.NaN },
        { audioUnwrappedOffsetSeconds: 0 },
        { audioOffsetSeconds: 0, audioUnwrappedOffsetSeconds: Number.POSITIVE_INFINITY },
    ])('refuses orphan or malformed source anchors %j', (fields) => {
        const clip = { startBeat: 0, loopEnabled: true, ...fields };
        expect(captureAudioSourceState(clip, 4, 120)).toBeNull();
        expect(
            projectAudioLoopPassSegments({
                clip,
                loopLengthBeats: 4,
                iterationStartBeat: 0,
                iterationEndBeat: 4,
                stretchRatio: 1,
                tempoAtClipStart: 120,
                secondsAtBeat: (beat) => beat / 2,
            })
        ).toEqual([]);
    });

    it('keeps the original pass head and wrapped reset inside a cut window with three parts', () => {
        const clip = {
            startBeat: 2,
            loopOriginBeat: 0,
            loopEnabled: true,
            audioOffsetSeconds: 1.5,
            audioLoopStartSeconds: 0,
            audioLoopPassEntrySeconds: 0.5,
            audioLoopPassOriginBeat: 1,
        };
        expect(
            projectAudioLoopPassSegments({
                clip,
                loopLengthBeats: 4,
                iterationStartBeat: 2,
                iterationEndBeat: 6,
                stretchRatio: 2,
                tempoAtClipStart: 120,
                secondsAtBeat: (beat) => beat / 2,
            })
        ).toEqual([
            { startOffsetBeats: 0, endOffsetBeats: 2, sourceStartSeconds: 1.5 },
            { startOffsetBeats: 2, endOffsetBeats: 3, sourceStartSeconds: 0 },
            { startOffsetBeats: 3, endOffsetBeats: 4, sourceStartSeconds: 0.5 },
        ]);
    });

    it.each([
        { audioOffsetBeats: 5, loopOriginBeat: 1, sourceHead: 0.5, headEnd: 3 },
        { audioOffsetBeats: 8, loopOriginBeat: -2, sourceHead: 0, headEnd: 4 },
    ])(
        'preserves legacy beat-region phase for offset $audioOffsetBeats across repeated passes',
        ({ audioOffsetBeats, loopOriginBeat, sourceHead, headEnd }) => {
            for (const iterationStartBeat of [6, 10, 14]) {
                const segments = projectAudioLoopPassSegments({
                    clip: { startBeat: 6, audioOffsetBeats, loopOriginBeat, loopEnabled: true },
                    loopLengthBeats: 4,
                    iterationStartBeat,
                    iterationEndBeat: iterationStartBeat + 4,
                    stretchRatio: 1,
                    tempoAtClipStart: 120,
                    secondsAtBeat: (beat) => (beat <= 8 ? beat / 2 : 4 + beat - 8),
                });
                const expected = [{ startOffsetBeats: 0, endOffsetBeats: headEnd, sourceStartSeconds: sourceHead }];
                if (headEnd < 4) {
                    expected.push({ startOffsetBeats: headEnd, endOffsetBeats: 4, sourceStartSeconds: 0 });
                }
                expect(segments).toEqual(expected);
            }
        }
    );

    it('keeps an authoritative unwrapped zero distinct from the audible entry and legacy beats', () => {
        const clip = {
            startBeat: 17,
            loopEnabled: true,
            loopOriginBeat: 0,
            audioOffsetBeats: 17,
            audioOffsetSeconds: 0.5,
            audioUnwrappedOffsetSeconds: 0,
        };
        expect(captureAudioSourceState(clip, 4, 60)).toMatchObject({
            audioOffsetSeconds: 0.5,
            audioUnwrappedOffsetSeconds: 0,
        });
    });

    it.each([0, -1, 7])(
        'keeps authoritative canonical head %s even without a captured loop boundary',
        (audioOffsetSeconds) => {
            expect(
                projectAudioLoopPassSegments({
                    clip: {
                        startBeat: 6,
                        loopOriginBeat: 1,
                        loopEnabled: true,
                        audioOffsetBeats: 5,
                        audioOffsetSeconds,
                    },
                    loopLengthBeats: 4,
                    iterationStartBeat: 6,
                    iterationEndBeat: 10,
                    stretchRatio: 1,
                    tempoAtClipStart: 120,
                    secondsAtBeat: (beat) => beat / 2,
                })[0]?.sourceStartSeconds
            ).toBe(audioOffsetSeconds);
        }
    );

    it('defaults a missing later pass entry to the canonical first entry independently of tempo and rate', () => {
        const clip = {
            startBeat: 4,
            loopOriginBeat: 2,
            loopEnabled: true,
            audioOffsetSeconds: 7,
            audioLoopStartSeconds: 5.5,
        };
        const heads = [4, 8].map(
            (iterationStartBeat) =>
                projectAudioLoopPassSegments({
                    clip,
                    loopLengthBeats: 4,
                    iterationStartBeat,
                    iterationEndBeat: iterationStartBeat + 4,
                    stretchRatio: 1.5,
                    tempoAtClipStart: 60,
                    secondsAtBeat: (beat) => (beat <= 4 ? beat / 2 : beat - 2),
                })[0]?.sourceStartSeconds
        );
        expect(heads).toEqual([7, 7]);
    });

    it.each([0, -1, 5.5])(
        'keeps signed source boundary %s independently of the new placement tempo',
        (audioLoopStartSeconds) => {
            const clip = {
                startBeat: 4,
                loopOriginBeat: 2,
                loopEnabled: true,
                audioOffsetSeconds: 7,
                audioLoopStartSeconds,
            };
            expect(resolveAudioLoopStartSeconds(clip, 120)).toBe(audioLoopStartSeconds);
            expect(resolveAudioLoopStartSeconds(clip, 60)).toBe(audioLoopStartSeconds);
        }
    );
    it('keeps the stored head while the loop boundary is inert with looping off', () => {
        expect(
            projectAudioLoopPassSegments({
                clip: {
                    startBeat: 4,
                    loopOriginBeat: 2,
                    loopEnabled: false,
                    audioOffsetSeconds: -1,
                    audioLoopStartSeconds: 5.5,
                },
                loopLengthBeats: 4,
                iterationStartBeat: 4,
                iterationEndBeat: 8,
                stretchRatio: 1.5,
                tempoAtClipStart: 60,
                secondsAtBeat: (beat) => beat,
            })
        ).toEqual([{ startOffsetBeats: 0, endOffsetBeats: 4, sourceStartSeconds: -1 }]);
    });
});

describe('initial audio pass continuity', () => {
    it('joins the first pass only for an explicit attack', () => {
        const input = {
            clip: {
                startBeat: 3.75,
                loopEnabled: true,
                loopOriginBeat: 4,
                audioOffsetSeconds: 0,
                audioLoopStartSeconds: 0.25,
                audioLoopPassEntrySeconds: 0.25,
                audioLoopPassOriginBeat: 4,
            },
            loopLengthBeats: 4,
            iterationStartBeat: 3.75,
            iterationEndBeat: 7.75,
            stretchRatio: 2,
            tempoAtClipStart: 120,
            secondsAtBeat: (beat: number) => beat / 2,
        };
        const original = projectAudioLoopPassSegments(input);
        expect(original).toHaveLength(2);
        expect(projectAudioPlaybackPassSegments({ ...input, isFirstIteration: true, fadeInBeats: 0.75 })).toEqual([
            { startOffsetBeats: 0, endOffsetBeats: 4, sourceStartSeconds: 0 },
        ]);
        expect(projectAudioPlaybackPassSegments({ ...input, isFirstIteration: false, fadeInBeats: 0.75 })).toEqual(
            original
        );
        expect(projectAudioPlaybackPassSegments({ ...input, isFirstIteration: true, fadeInBeats: 0 })).toEqual(
            original
        );
    });

    it('joins only a source-contiguous head using integrated timeline seconds', () => {
        const segments = [
            { startOffsetBeats: 0, endOffsetBeats: 0.25, sourceStartSeconds: 0 },
            { startOffsetBeats: 0.25, endOffsetBeats: 1, sourceStartSeconds: 0.25 },
            { startOffsetBeats: 1, endOffsetBeats: 2, sourceStartSeconds: 0.1 },
        ];
        const seconds = (beat: number) => (beat <= 4 ? beat * 0.5 : 2 + beat - 4);
        expect(coalesceInitialAudioPassSegments(segments, 3.75, 2, seconds)).toEqual([
            { startOffsetBeats: 0, endOffsetBeats: 1, sourceStartSeconds: 0 },
            { startOffsetBeats: 1, endOffsetBeats: 2, sourceStartSeconds: 0.1 },
        ]);
        expect(
            coalesceInitialAudioPassSegments(
                [
                    { startOffsetBeats: 0, endOffsetBeats: 0.25, sourceStartSeconds: 0 },
                    { startOffsetBeats: 0.25, endOffsetBeats: 1, sourceStartSeconds: 0.2 },
                ],
                3.75,
                2,
                seconds
            )
        ).toHaveLength(2);
    });
});

describe('loop passes on grids that do not divide exactly in floating point', () => {
    const passNumbers = Array.from({ length: 60 }, (_, pass) => pass);
    const entries = { audioOffsetSeconds: 0.25, audioLoopStartSeconds: 1.5, audioLoopPassEntrySeconds: 0.75 };
    const grids = [
        { length: '1/3', loopLengthBeats: 1 / 3 },
        { length: '2/3', loopLengthBeats: 2 / 3 },
        { length: '4/3', loopLengthBeats: 4 / 3 },
        { length: '0.8', loopLengthBeats: 0.8 },
        { length: '0.75', loopLengthBeats: 0.75 },
    ].flatMap((grid) => [0, 8].map((startBeat) => ({ ...grid, startBeat })));

    type Grid = { startBeat: number; loopLengthBeats: number };
    type Anchors = { loopOriginBeat?: number; audioLoopPassOriginBeat?: number };

    const secondsAtBeat = (beat: number) => beat / 2;
    const near = (actual: number, expected: number) => Math.abs(actual - expected) <= CLIP_LOOP_WINDOW_BEAT_TOLERANCE;
    const passWindow = ({ startBeat, loopLengthBeats }: Grid, pass: number) => {
        const iterationStartBeat = startBeat + pass * loopLengthBeats;
        return { iterationStartBeat, iterationEndBeat: iterationStartBeat + loopLengthBeats };
    };
    const passInput = (grid: Grid, window: ReturnType<typeof passWindow>, anchors: Anchors = {}) => ({
        clip: {
            startBeat: grid.startBeat,
            loopEnabled: true,
            audioLoopPassOriginBeat: grid.startBeat,
            ...entries,
            ...anchors,
        },
        loopLengthBeats: grid.loopLengthBeats,
        ...window,
        stretchRatio: 1,
        tempoAtClipStart: 120,
        secondsAtBeat,
    });
    const phasedAnchors = ({ startBeat, loopLengthBeats }: Grid) => ({
        loopOriginBeat: startBeat - loopLengthBeats / 4,
    });
    const midPassAnchors = ({ startBeat, loopLengthBeats }: Grid) => ({
        audioLoopPassOriginBeat: startBeat - loopLengthBeats / 4,
    });

    it.each(grids)('reads each $length-beat pass once from its entry, clip at beat $startBeat', (grid) => {
        const badPasses = passNumbers.filter((pass) => {
            const window = passWindow(grid, pass);
            const [only, ...rest] = projectAudioLoopPassSegments(passInput(grid, window));
            const entry = pass === 0 ? entries.audioOffsetSeconds : entries.audioLoopPassEntrySeconds;
            return !(
                only !== undefined &&
                rest.length === 0 &&
                only.startOffsetBeats === 0 &&
                only.endOffsetBeats === window.iterationEndBeat - window.iterationStartBeat &&
                only.sourceStartSeconds === entry
            );
        });

        expect(badPasses).toEqual([]);
    });

    it('emits no second segment when the window end rounds past the pass end', () => {
        const grid = { startBeat: 8, loopLengthBeats: 0.8 };
        const window = { iterationStartBeat: 8.8, iterationEndBeat: 9.600000000000001 };

        expect(projectAudioLoopPassSegments(passInput(grid, window))).toEqual([
            {
                startOffsetBeats: 0,
                endOffsetBeats: window.iterationEndBeat - window.iterationStartBeat,
                sourceStartSeconds: entries.audioLoopPassEntrySeconds,
            },
        ]);
    });

    it.each(grids)('splits each phased $length-beat pass at its wrap, clip at beat $startBeat', (grid) => {
        const badPasses = passNumbers.filter((pass) => {
            const window = passWindow(grid, pass);
            const [head, wrapped, ...rest] = projectAudioLoopPassSegments(passInput(grid, window, phasedAnchors(grid)));
            const headEntry = pass === 0 ? entries.audioOffsetSeconds : entries.audioLoopPassEntrySeconds;
            return !(
                head !== undefined &&
                wrapped !== undefined &&
                rest.length === 0 &&
                head.startOffsetBeats === 0 &&
                near(head.endOffsetBeats, (grid.loopLengthBeats * 3) / 4) &&
                wrapped.startOffsetBeats === head.endOffsetBeats &&
                wrapped.endOffsetBeats === window.iterationEndBeat - window.iterationStartBeat &&
                near(head.sourceStartSeconds, headEntry) &&
                near(wrapped.sourceStartSeconds, entries.audioLoopStartSeconds)
            );
        });

        expect(badPasses).toEqual([]);
    });

    it.each(grids)('enters mid-pass then at each $length-beat pass head, clip at beat $startBeat', (grid) => {
        const badPasses = passNumbers.filter((pass) => {
            const window = passWindow(grid, pass);
            const [tail, head, ...rest] = projectAudioLoopPassAnchoredSegments(
                passInput(grid, window, midPassAnchors(grid))
            );
            const tailEntry =
                pass === 0
                    ? entries.audioOffsetSeconds
                    : entries.audioLoopPassEntrySeconds + secondsAtBeat(grid.loopLengthBeats / 4);
            return !(
                tail !== undefined &&
                head !== undefined &&
                rest.length === 0 &&
                tail.startOffsetBeats === 0 &&
                near(tail.endOffsetBeats, (grid.loopLengthBeats * 3) / 4) &&
                head.startOffsetBeats === tail.endOffsetBeats &&
                head.endOffsetBeats === window.iterationEndBeat - window.iterationStartBeat &&
                near(tail.sourceStartSeconds, tailEntry) &&
                near(head.sourceStartSeconds, entries.audioLoopPassEntrySeconds) &&
                head.anchorSourceSeconds === entries.audioLoopPassEntrySeconds
            );
        });

        expect(badPasses).toEqual([]);
    });

    it.each(
        grids.flatMap((grid) => [
            { ...grid, anchoring: 'on the grid', anchors: {} },
            { ...grid, anchoring: 'phased', anchors: phasedAnchors(grid) },
            { ...grid, anchoring: 'mid-pass', anchors: midPassAnchors(grid) },
        ])
    )('covers consecutive $length-beat passes without holes or slivers, $anchoring at beat $startBeat', (grid) => {
        const badPasses = passNumbers.filter((pass) => {
            const window = passWindow(grid, pass);
            const segments = projectAudioLoopPassSegments(passInput(grid, window, grid.anchors));
            let coveredBeats = 0;
            for (const segment of segments) {
                const lengthBeats = segment.endOffsetBeats - segment.startOffsetBeats;
                if (segment.startOffsetBeats !== coveredBeats || lengthBeats < CLIP_LOOP_WINDOW_BEAT_TOLERANCE) {
                    return true;
                }
                coveredBeats = segment.endOffsetBeats;
            }
            return !near(window.iterationStartBeat + coveredBeats, passWindow(grid, pass + 1).iterationStartBeat);
        });

        expect(badPasses).toEqual([]);
    });

    it.each([
        {
            noise: 'just above zero',
            startBeat: 0.9,
            firstEntry: entries.audioOffsetSeconds,
            laterEntry: entries.audioLoopPassEntrySeconds,
        },
        {
            noise: 'just below a whole loop',
            startBeat: 1.2,
            firstEntry: entries.audioLoopStartSeconds,
            laterEntry: entries.audioLoopStartSeconds,
        },
    ])('reads one whole body when the loop phase is float noise $noise', ({ startBeat, firstEntry, laterEntry }) => {
        const grid = { startBeat, loopLengthBeats: 0.3 };
        const badPasses = passNumbers.filter((pass) => {
            const window = passWindow(grid, pass);
            const [only, ...rest] = projectAudioLoopPassSegments(passInput(grid, window, { loopOriginBeat: 0.3 }));
            return !(
                only !== undefined &&
                rest.length === 0 &&
                only.startOffsetBeats === 0 &&
                only.endOffsetBeats === window.iterationEndBeat - window.iterationStartBeat &&
                near(only.sourceStartSeconds, pass === 0 ? firstEntry : laterEntry)
            );
        });

        expect(badPasses).toEqual([]);
    });

    it('reads a beat-only clip from its reset when the loop phase rounds to just under a whole loop', () => {
        const grid = { startBeat: 1.2, loopLengthBeats: 0.3 };
        const clip = { startBeat: 1.2, loopOriginBeat: 0.3, loopEnabled: true, audioOffsetBeats: 0.9 + 0.5 };
        const badPasses = passNumbers.filter((pass) => {
            const window = passWindow(grid, pass);
            const [only, ...rest] = projectAudioLoopPassSegments({ ...passInput(grid, window), clip });
            return !(only !== undefined && rest.length === 0 && near(only.sourceStartSeconds, secondsAtBeat(0.5)));
        });

        expect(badPasses).toEqual([]);
    });

    it('reads each pass within rounding of zero, never before it, when the clip starts one float step before a seam', () => {
        const loopLengthBeats = 1 / 3;
        const startBeat = Array.from({ length: 6 }, () => loopLengthBeats).reduce((sum, beats) => sum + beats);
        const grid = { startBeat, loopLengthBeats };
        const clip = {
            startBeat,
            loopEnabled: true,
            audioOffsetSeconds: 0,
            audioLoopStartSeconds: 0,
            audioLoopPassEntrySeconds: 0,
            audioLoopPassOriginBeat: 0,
        };
        expect(startBeat).toBeLessThan(6 * loopLengthBeats);
        const badPasses = passNumbers.filter((pass) => {
            const window = passWindow(grid, pass);
            const [only, ...rest] = projectAudioLoopPassSegments({ ...passInput(grid, window), clip });
            return !(
                only !== undefined &&
                rest.length === 0 &&
                only.sourceStartSeconds >= 0 &&
                near(only.sourceStartSeconds, 0)
            );
        });

        expect(badPasses).toEqual([]);
    });

    it('reads the same source entry from a region rebased one float step after a seam', () => {
        const snapshot = {
            startBeat: 0,
            audioOffsetSeconds: 1,
            audioLoopStartSeconds: 1,
            audioLoopPassEntrySeconds: 1,
            audioLoopPassOriginBeat: 0,
            loopOriginBeat: 0,
            loopLength: 1 / 3,
        };
        const rebaseBeat = 2.3333333333333335;
        const rebased = audioSourceSnapshotAtBeat(snapshot, rebaseBeat, 1, true, secondsAtBeat);
        if (!rebased) {
            throw new Error('Expected a rebased source');
        }
        const region = { ...rebased, startBeat: rebaseBeat };
        const fromOriginal = audioSourceSnapshotAtBeat(snapshot, 2.416666666666667, 1, true, secondsAtBeat);
        const fromRegion = audioSourceSnapshotAtBeat(region, 2.416666666666667, 1, true, secondsAtBeat);

        expect(fromRegion?.audioOffsetSeconds).toBe(fromOriginal?.audioOffsetSeconds);
    });

    it.each([
        { part: 'wrapped', advanceBeats: 1 / 480, headBeats: 2 / 3 - 1 / 480 },
        { part: 'head', advanceBeats: 2 / 3 - 1 / 480, headBeats: 1 / 480 },
    ])('keeps a 1/480-beat $part part as its own segment', ({ advanceBeats, headBeats }) => {
        const grid = { startBeat: 8, loopLengthBeats: 2 / 3 };
        const window = passWindow(grid, 0);
        const segments = projectAudioLoopPassSegments(
            passInput(grid, window, { loopOriginBeat: grid.startBeat - advanceBeats })
        );

        expect(segments).toEqual([
            {
                startOffsetBeats: 0,
                endOffsetBeats: expect.closeTo(headBeats, 9),
                sourceStartSeconds: entries.audioOffsetSeconds,
            },
            {
                startOffsetBeats: expect.closeTo(headBeats, 9),
                endOffsetBeats: window.iterationEndBeat - window.iterationStartBeat,
                sourceStartSeconds: entries.audioLoopStartSeconds,
            },
        ]);
    });
});
