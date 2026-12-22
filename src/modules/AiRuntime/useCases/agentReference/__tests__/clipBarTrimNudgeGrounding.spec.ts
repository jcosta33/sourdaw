import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { defaultTransportState, timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';

import { type ProjectContext, type ProjectContextClip, type ProjectContextTrack } from '../../../models/ProjectContext';
import { bridgeGroundedLlmToolCalls } from '../bridgeGroundedLlmToolCalls';
import { getValueMismatchReason } from '../groundingStrategies/getValueMismatchReason';

function makeClip(startBeat: number, endBeat: number): ProjectContextClip {
    return {
        id: 'clip-verse',
        name: 'Verse',
        type: 'midi',
        startBeat,
        endBeat,
        gain: 1,
        locked: false,
        noteCount: 4,
    };
}

function makeContext(
    options: {
        startBeat?: number;
        endBeat?: number;
        timeSignature?: [number, number];
    } = {}
): ProjectContext {
    const { startBeat = 0, endBeat = 16, timeSignature = [4, 4] } = options;
    const clip = makeClip(startBeat, endBeat);
    const track: ProjectContextTrack = {
        id: 'track-lead',
        name: 'Lead',
        kind: 'midi',
        muted: false,
        soloed: false,
        soloSafe: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        automationMode: 'read',
        outputId: 'master',
        clipCount: 1,
        deviceCount: 0,
        clips: [clip],
        devices: [],
        sends: [],
    };
    return {
        tempo: 120,
        timeSignature,
        isPlaying: false,
        isRecording: false,
        isLooping: false,
        loopStart: 0,
        loopEnd: 0,
        punchInEnabled: false,
        punchInBeat: 0,
        punchOutBeat: 0,
        metronomeEnabled: false,
        metronomeVolume: 0,
        masterGain: 1,
        tracks: [track],
        selectedTrackId: 'track-lead',
        selectedClipId: 'clip-verse',
        selectedClipIds: ['clip-verse'],
        activeView: 'arrange',
        playheadPosition: 0,
    };
}

function setMeter(
    context: ProjectContext,
    changes: readonly { beat: number; numerator: number; denominator: number }[] = []
) {
    transportStore.set({
        ...defaultTransportState,
        timeSignatureNumerator: context.timeSignature[0],
        timeSignatureDenominator: context.timeSignature[1],
    });
    timeSignatureMapStore.set({
        changes: changes.map((change, index) => ({ id: `change-${index}`, ...change })),
    });
}

function ground(name: string, args: Record<string, unknown>, prompt: string, context: ProjectContext) {
    return bridgeGroundedLlmToolCalls({
        calls: [{ name, arguments: args }],
        prompt,
        context,
        markerSignatures: [],
        sectionSignatures: [],
    });
}

beforeEach(() => {
    setMeter(makeContext());
});

afterEach(() => {
    transportStore.set(defaultTransportState);
    timeSignatureMapStore.set({ changes: [] });
});

describe('bar-based clip trim and nudge grounding', () => {
    describe('4/4 uniform meter', () => {
        it('accepts bar-converted trimClipEnd and rejects raw bar number', () => {
            const context = makeContext({ startBeat: 0, endBeat: 16 });
            setMeter(context);

            const accepted = ground(
                'trimClipEnd',
                { clipId: 'clip-verse', newEndBeat: 8 },
                'trim clip end on Verse to bar 3',
                context
            );
            expect(accepted.actions).toEqual([
                { type: 'trimClipEnd', payload: { clipId: 'clip-verse', newEndBeat: 8 } },
            ]);
            expect(accepted.rejections).toHaveLength(0);

            const rejected = ground(
                'trimClipEnd',
                { clipId: 'clip-verse', newEndBeat: 3 },
                'trim clip end on Verse to bar 3',
                context
            );
            expect(rejected.actions).toEqual([]);
            expect(rejected.rejections.map((r) => r.reason)).toEqual([getValueMismatchReason('newEndBeat')]);
        });

        it('accepts bar-converted trimClipStart and rejects raw bar number', () => {
            const context = makeContext({ startBeat: 0, endBeat: 16 });
            setMeter(context);

            const accepted = ground(
                'trimClipStart',
                { clipId: 'clip-verse', newStartBeat: 8 },
                'trim clip start on Verse to bar 3',
                context
            );
            expect(accepted.actions).toEqual([
                { type: 'trimClipStart', payload: { clipId: 'clip-verse', newStartBeat: 8 } },
            ]);
            expect(accepted.rejections).toHaveLength(0);

            const rejected = ground(
                'trimClipStart',
                { clipId: 'clip-verse', newStartBeat: 3 },
                'trim clip start on Verse to bar 3',
                context
            );
            expect(rejected.actions).toEqual([]);
            expect(rejected.rejections.map((r) => r.reason)).toEqual([getValueMismatchReason('newStartBeat')]);
        });

        it('accepts positive bar-converted nudgeClip and rejects raw bar count', () => {
            const context = makeContext({ startBeat: 0, endBeat: 16 });
            setMeter(context);

            const accepted = ground(
                'nudgeClip',
                { clipId: 'clip-verse', beats: 8 },
                'nudge clip Verse by 2 bars',
                context
            );
            expect(accepted.actions).toEqual([{ type: 'nudgeClip', payload: { clipId: 'clip-verse', beats: 8 } }]);
            expect(accepted.rejections).toHaveLength(0);

            const rejected = ground(
                'nudgeClip',
                { clipId: 'clip-verse', beats: 2 },
                'nudge clip Verse by 2 bars',
                context
            );
            expect(rejected.actions).toEqual([]);
            expect(rejected.rejections.map((r) => r.reason)).toEqual([getValueMismatchReason('beats')]);
        });

        it('accepts negative signed bar delta on nudgeClip and rejects wrong signs or raw count', () => {
            const context = makeContext({ startBeat: 8, endBeat: 16 });
            setMeter(context);

            const accepted = ground(
                'nudgeClip',
                { clipId: 'clip-verse', beats: -4 },
                'nudge clip Verse by -1 bar',
                context
            );
            expect(accepted.actions).toEqual([{ type: 'nudgeClip', payload: { clipId: 'clip-verse', beats: -4 } }]);
            expect(accepted.rejections).toHaveLength(0);

            for (const bad of [-1, 4]) {
                const rejected = ground(
                    'nudgeClip',
                    { clipId: 'clip-verse', beats: bad },
                    'nudge clip Verse by -1 bar',
                    context
                );
                expect(rejected.actions).toEqual([]);
                expect(rejected.rejections.map((r) => r.reason)).toEqual([getValueMismatchReason('beats')]);
            }
        });

        it('accepts backward direction word on nudgeClip and rejects positive or raw count', () => {
            const context = makeContext({ startBeat: 8, endBeat: 16 });
            setMeter(context);

            const accepted = ground(
                'nudgeClip',
                { clipId: 'clip-verse', beats: -8 },
                'nudge clip Verse back 2 bars',
                context
            );
            expect(accepted.actions).toEqual([{ type: 'nudgeClip', payload: { clipId: 'clip-verse', beats: -8 } }]);
            expect(accepted.rejections).toHaveLength(0);

            for (const bad of [8, -2]) {
                const rejected = ground(
                    'nudgeClip',
                    { clipId: 'clip-verse', beats: bad },
                    'nudge clip Verse back 2 bars',
                    context
                );
                expect(rejected.actions).toEqual([]);
                expect(rejected.rejections.map((r) => r.reason)).toEqual([getValueMismatchReason('beats')]);
            }
        });

        it('continues accepting beat and bare-number requests', () => {
            const context = makeContext({ startBeat: 0, endBeat: 16 });
            setMeter(context);

            expect(
                ground(
                    'trimClipEnd',
                    { clipId: 'clip-verse', newEndBeat: 8 },
                    'trim clip end on Verse to beat 8',
                    context
                ).actions
            ).toEqual([{ type: 'trimClipEnd', payload: { clipId: 'clip-verse', newEndBeat: 8 } }]);

            expect(
                ground(
                    'trimClipStart',
                    { clipId: 'clip-verse', newStartBeat: 2 },
                    'trim clip start on Verse to beat 2',
                    context
                ).actions
            ).toEqual([{ type: 'trimClipStart', payload: { clipId: 'clip-verse', newStartBeat: 2 } }]);

            expect(
                ground('nudgeClip', { clipId: 'clip-verse', beats: 2 }, 'nudge clip Verse by 2 beats', context).actions
            ).toEqual([{ type: 'nudgeClip', payload: { clipId: 'clip-verse', beats: 2 } }]);

            const laterClip = makeContext({ startBeat: 4, endBeat: 16 });
            setMeter(laterClip);
            expect(
                ground('nudgeClip', { clipId: 'clip-verse', beats: -2 }, 'nudge clip Verse by -2 beats', laterClip)
                    .actions
            ).toEqual([{ type: 'nudgeClip', payload: { clipId: 'clip-verse', beats: -2 } }]);

            expect(
                ground('trimClipEnd', { clipId: 'clip-verse', newEndBeat: 8 }, 'trim clip end on Verse to 8', context)
                    .actions
            ).toEqual([{ type: 'trimClipEnd', payload: { clipId: 'clip-verse', newEndBeat: 8 } }]);
        });
    });

    describe('meter changes and non-4/4 meters', () => {
        it('uses the time-signature map for trimClipEnd and trimClipStart across 4/4 -> 3/4', () => {
            const context = makeContext({ startBeat: 0, endBeat: 20 });
            setMeter(context, [{ beat: 8, numerator: 3, denominator: 4 }]);

            const acceptedEnd = ground(
                'trimClipEnd',
                { clipId: 'clip-verse', newEndBeat: 11 },
                'trim clip end on Verse to bar 4',
                context
            );
            expect(acceptedEnd.actions).toEqual([
                { type: 'trimClipEnd', payload: { clipId: 'clip-verse', newEndBeat: 11 } },
            ]);
            for (const bad of [12, 4]) {
                const rejected = ground(
                    'trimClipEnd',
                    { clipId: 'clip-verse', newEndBeat: bad },
                    'trim clip end on Verse to bar 4',
                    context
                );
                expect(rejected.actions).toEqual([]);
            }

            const acceptedStart = ground(
                'trimClipStart',
                { clipId: 'clip-verse', newStartBeat: 11 },
                'trim clip start on Verse to bar 4',
                context
            );
            expect(acceptedStart.actions).toEqual([
                { type: 'trimClipStart', payload: { clipId: 'clip-verse', newStartBeat: 11 } },
            ]);
            for (const bad of [12, 4]) {
                const rejected = ground(
                    'trimClipStart',
                    { clipId: 'clip-verse', newStartBeat: bad },
                    'trim clip start on Verse to bar 4',
                    context
                );
                expect(rejected.actions).toEqual([]);
            }
        });

        it('computes nudgeClip bar deltas from the clip bar across 4/4 -> 3/4', () => {
            // Clip starting at bar 2 (beat 4): +2 bars -> bar 4 (beat 11) => +7 beats.
            const bar2 = makeContext({ startBeat: 4, endBeat: 12 });
            setMeter(bar2, [{ beat: 8, numerator: 3, denominator: 4 }]);
            expect(
                ground('nudgeClip', { clipId: 'clip-verse', beats: 7 }, 'nudge clip Verse by 2 bars', bar2).actions
            ).toEqual([{ type: 'nudgeClip', payload: { clipId: 'clip-verse', beats: 7 } }]);
            for (const bad of [8, 6, 2]) {
                expect(
                    ground('nudgeClip', { clipId: 'clip-verse', beats: bad }, 'nudge clip Verse by 2 bars', bar2)
                        .actions
                ).toEqual([]);
            }

            // Clip starting at bar 3 (beat 8, in 3/4): +2 bars -> bar 5 (beat 14) => +6 beats.
            const bar3 = makeContext({ startBeat: 8, endBeat: 16 });
            setMeter(bar3, [{ beat: 8, numerator: 3, denominator: 4 }]);
            expect(
                ground('nudgeClip', { clipId: 'clip-verse', beats: 6 }, 'nudge clip Verse by 2 bars', bar3).actions
            ).toEqual([{ type: 'nudgeClip', payload: { clipId: 'clip-verse', beats: 6 } }]);
            for (const bad of [8, 2]) {
                expect(
                    ground('nudgeClip', { clipId: 'clip-verse', beats: bad }, 'nudge clip Verse by 2 bars', bar3)
                        .actions
                ).toEqual([]);
            }

            // Clip starting at bar 4 (beat 11): -2 bars -> bar 2 (beat 4) => -7 beats.
            const bar4 = makeContext({ startBeat: 11, endBeat: 20 });
            setMeter(bar4, [{ beat: 8, numerator: 3, denominator: 4 }]);
            expect(
                ground('nudgeClip', { clipId: 'clip-verse', beats: -7 }, 'nudge clip Verse by -2 bars', bar4).actions
            ).toEqual([{ type: 'nudgeClip', payload: { clipId: 'clip-verse', beats: -7 } }]);
            for (const bad of [-8, -6, -2]) {
                expect(
                    ground('nudgeClip', { clipId: 'clip-verse', beats: bad }, 'nudge clip Verse by -2 bars', bar4)
                        .actions
                ).toEqual([]);
            }
        });

        it('handles mid-bar meter changes for trimClipEnd', () => {
            const context = makeContext({ startBeat: 0, endBeat: 16 });
            setMeter(context, [{ beat: 6, numerator: 3, denominator: 4 }]);

            expect(
                ground(
                    'trimClipEnd',
                    { clipId: 'clip-verse', newEndBeat: 9 },
                    'trim clip end on Verse to bar 3',
                    context
                ).actions
            ).toEqual([{ type: 'trimClipEnd', payload: { clipId: 'clip-verse', newEndBeat: 9 } }]);

            for (const bad of [8, 3]) {
                expect(
                    ground(
                        'trimClipEnd',
                        { clipId: 'clip-verse', newEndBeat: bad },
                        'trim clip end on Verse to bar 3',
                        context
                    ).actions
                ).toEqual([]);
            }
        });

        it('handles non-4/4 base meter (6/8, 1 bar = 3 beats)', () => {
            const context = makeContext({ startBeat: 0, endBeat: 12, timeSignature: [6, 8] });
            setMeter(context);

            expect(
                ground(
                    'trimClipEnd',
                    { clipId: 'clip-verse', newEndBeat: 6 },
                    'trim clip end on Verse to bar 3',
                    context
                ).actions
            ).toEqual([{ type: 'trimClipEnd', payload: { clipId: 'clip-verse', newEndBeat: 6 } }]);
            for (const bad of [8, 3]) {
                expect(
                    ground(
                        'trimClipEnd',
                        { clipId: 'clip-verse', newEndBeat: bad },
                        'trim clip end on Verse to bar 3',
                        context
                    ).actions
                ).toEqual([]);
            }

            expect(
                ground('nudgeClip', { clipId: 'clip-verse', beats: 6 }, 'nudge clip Verse by 2 bars', context).actions
            ).toEqual([{ type: 'nudgeClip', payload: { clipId: 'clip-verse', beats: 6 } }]);
            for (const bad of [8, 2]) {
                expect(
                    ground('nudgeClip', { clipId: 'clip-verse', beats: bad }, 'nudge clip Verse by 2 bars', context)
                        .actions
                ).toEqual([]);
            }
        });
    });

    describe('fail-closed edge cases', () => {
        it('rejects invalid bar numbers', () => {
            const context = makeContext({ startBeat: 0, endBeat: 16 });
            setMeter(context);

            for (const [prompt, value] of [
                ['trim clip end on Verse to bar 0', 0],
                ['trim clip end on Verse to bar 2.5', 6],
                ['trim clip end on Verse to bar -1', -4],
            ] as const) {
                const result = ground('trimClipEnd', { clipId: 'clip-verse', newEndBeat: value }, prompt, context);
                expect(result.actions).toEqual([]);
                expect(result.rejections.length).toBeGreaterThan(0);
            }
        });

        it('rejects wrong unit shapes and compound phrases', () => {
            const context = makeContext({ startBeat: 0, endBeat: 16 });
            setMeter(context);

            expect(
                ground(
                    'trimClipEnd',
                    { clipId: 'clip-verse', newEndBeat: 12 },
                    'trim clip end on Verse to 3 bars',
                    context
                ).actions
            ).toEqual([]);
            expect(
                ground('nudgeClip', { clipId: 'clip-verse', beats: 8 }, 'nudge clip Verse to bar 3', context).actions
            ).toEqual([]);
            expect(
                ground(
                    'trimClipEnd',
                    { clipId: 'clip-verse', newEndBeat: 9 },
                    'trim clip end on Verse to bar 3 beat 1',
                    context
                ).actions
            ).toEqual([]);
        });

        it('rejects non-musical units and percentages', () => {
            const context = makeContext({ startBeat: 0, endBeat: 16 });
            setMeter(context);

            expect(
                ground(
                    'trimClipEnd',
                    { clipId: 'clip-verse', newEndBeat: 2 },
                    'trim clip end on Verse to 2 seconds',
                    context
                ).actions
            ).toEqual([]);
            expect(
                ground('nudgeClip', { clipId: 'clip-verse', beats: 500 }, 'nudge clip Verse by 500 ms', context).actions
            ).toEqual([]);
            expect(
                ground('trimClipEnd', { clipId: 'clip-verse', newEndBeat: 8 }, 'trim clip end on Verse to 50%', context)
                    .actions
            ).toEqual([]);
        });

        it('handles fractional bar deltas in uniform meter and fails closed across a meter change', () => {
            const uniform = makeContext({ startBeat: 0, endBeat: 16 });
            setMeter(uniform);
            expect(
                ground('nudgeClip', { clipId: 'clip-verse', beats: 2 }, 'nudge clip Verse by 0.5 bars', uniform).actions
            ).toEqual([{ type: 'nudgeClip', payload: { clipId: 'clip-verse', beats: 2 } }]);

            // Clip at beat 0 with a meter change at beat 1 (strictly inside (0, 2)): fails closed.
            const crossing = makeContext({ startBeat: 0, endBeat: 16 });
            setMeter(crossing, [{ beat: 1, numerator: 3, denominator: 4 }]);
            expect(
                ground('nudgeClip', { clipId: 'clip-verse', beats: 2 }, 'nudge clip Verse by 0.5 bars', crossing)
                    .actions
            ).toEqual([]);

            // Negative fractional bar delta starting on a meter change (4/4 -> 3/4 at beat 8) uses the outgoing 4/4 meter.
            const onChange = makeContext({ startBeat: 8, endBeat: 16 });
            setMeter(onChange, [{ beat: 8, numerator: 3, denominator: 4 }]);
            expect(
                ground('nudgeClip', { clipId: 'clip-verse', beats: -2 }, 'nudge clip Verse by -0.5 bars', onChange)
                    .actions
            ).toEqual([{ type: 'nudgeClip', payload: { clipId: 'clip-verse', beats: -2 } }]);
            expect(
                ground('nudgeClip', { clipId: 'clip-verse', beats: -1.5 }, 'nudge clip Verse by -0.5 bars', onChange)
                    .actions
            ).toEqual([]);

            // Negative fractional bar delta that would land before beat 0 fails closed.
            const nearStart = makeContext({ startBeat: 1, endBeat: 16 });
            setMeter(nearStart);
            expect(
                ground('nudgeClip', { clipId: 'clip-verse', beats: -2 }, 'nudge clip Verse by -0.5 bars', nearStart)
                    .actions
            ).toEqual([]);
        });

        it('handles integer bar deltas starting on a mid-bar meter change', () => {
            const context = makeContext({ startBeat: 6, endBeat: 16 });
            setMeter(context, [{ beat: 6, numerator: 3, denominator: 4 }]);

            expect(
                ground('nudgeClip', { clipId: 'clip-verse', beats: 3 }, 'nudge clip Verse by 1 bar', context).actions
            ).toEqual([{ type: 'nudgeClip', payload: { clipId: 'clip-verse', beats: 3 } }]);
            expect(
                ground('nudgeClip', { clipId: 'clip-verse', beats: 5 }, 'nudge clip Verse by 1 bar', context).actions
            ).toEqual([]);
            expect(
                ground('nudgeClip', { clipId: 'clip-verse', beats: -4 }, 'nudge clip Verse by -1 bar', context).actions
            ).toEqual([]);
        });

        it('rejects ambiguous or contradictory direction words on nudgeClip', () => {
            const context = makeContext({ startBeat: 8, endBeat: 16 });
            setMeter(context);

            for (const [prompt, beats] of [
                ['nudge clip Verse back and forward 2 bars', -8],
                ['nudge clip Verse forward -2 bars', -8],
                ['nudge clip Verse back +2 bars', 8],
                ['nudge clip Verse left and right -2 bars', -8],
            ] as const) {
                const result = ground('nudgeClip', { clipId: 'clip-verse', beats }, prompt, context);
                expect(result.actions).toEqual([]);
                expect(result.rejections.map((r) => r.reason)).toEqual([getValueMismatchReason('beats')]);
            }
        });

        it('fails closed when transportStore meter disagrees with context.timeSignature', () => {
            const context = makeContext({ startBeat: 0, endBeat: 16, timeSignature: [3, 4] });
            transportStore.set({
                ...defaultTransportState,
                timeSignatureNumerator: 4,
                timeSignatureDenominator: 4,
            });
            timeSignatureMapStore.set({ changes: [] });

            expect(
                ground(
                    'trimClipEnd',
                    { clipId: 'clip-verse', newEndBeat: 6 },
                    'trim clip end on Verse to bar 3',
                    context
                ).actions
            ).toEqual([]);
            expect(
                ground('nudgeClip', { clipId: 'clip-verse', beats: 6 }, 'nudge clip Verse by 2 bars', context).actions
            ).toEqual([]);
        });
    });
});
