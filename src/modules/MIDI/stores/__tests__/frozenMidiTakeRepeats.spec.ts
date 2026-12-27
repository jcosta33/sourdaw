import { describe, expect, it } from 'vitest';

import {
    frozenMidiTakeOccurrenceOriginBeat,
    frozenMidiTakeRepeatAt,
    frozenMidiTakeRepeats,
    frozenMidiTakeSourceBeat,
    type FrozenMidiTakeFragment,
} from '../frozenMidiTakeRepeats';
import { type FrozenMidiTakeSource } from '../isFrozenMidiTakeSource';

const rows: FrozenMidiTakeSource['rows'] = {
    notes: { present: true, value: [] },
    controlChanges: { present: false, value: [] },
    pitchBends: { present: false, value: [] },
};

/** The first pass of a recording begun at 6 in loop [8, 12): its take reads source 2 at 8. */
const firstPass: FrozenMidiTakeSource = {
    sourceClipId: 'source',
    rows,
    sourceEntryBeat: 2,
    sourceEndBeat: 6,
    phaseHeadBeat: 8,
    passLengthBeats: 4,
};

function spans(fragment: FrozenMidiTakeFragment, fromBeat: number, toBeat: number): number[][] {
    return frozenMidiTakeRepeats(firstPass, fragment, fromBeat, toBeat).map((repeat) => [
        repeat.absoluteOccurrenceIndex,
        repeat.startBeat,
        repeat.passHeadBeat,
        repeat.endBeat,
        repeat.strideBeats,
    ]);
}

describe('frozen MIDI take repeats', () => {
    it('reads a fragment that does not loop as one repeat, from the fragment start to its end', () => {
        // A comp from the clip start at 6 reads source 0 there: the run-up, with no rule of its own.
        expect(spans({ startBeat: 6, endBeat: 12 }, 6, 12)).toEqual([[0, 6, 8, 12, 6]]);
        expect(spans({ startBeat: 6, endBeat: 8 }, 6, 8)).toEqual([[0, 6, 8, 8, 2]]);
        // Past the pass end it reads straight through, as live does.
        expect(spans({ startBeat: 9, endBeat: 20 }, 9, 20)).toEqual([[0, 9, 8, 20, 11]]);
    });

    it.each([
        {
            fromBeat: 9.5,
            toBeat: 17.5,
            expected: [
                [0, 9.5, 8, 13.5, 4],
                [1, 13.5, 12, 17.5, 4],
            ],
        },
        { fromBeat: 14, toBeat: 15, expected: [[1, 13.5, 12, 17.5, 4]] },
        { fromBeat: 17.5, toBeat: 30, expected: [] },
    ])(
        'restarts a looping fragment every loop length from its own start over [$fromBeat, $toBeat)',
        ({ fromBeat, toBeat, expected }) => {
            expect(
                spans({ startBeat: 9.5, endBeat: 17.5, loopEnabled: true, loopLength: 4 }, fromBeat, toBeat)
            ).toEqual(expected);
        }
    );

    it('restarts every loop length, not every pass length, when the clip loops on another length', () => {
        // The pass is four beats; the clip loops every two, then every six.
        expect(spans({ startBeat: 8, endBeat: 14, loopEnabled: true, loopLength: 2 }, 8, 14)).toEqual([
            [0, 8, 8, 10, 2],
            [1, 10, 10, 12, 2],
            [2, 12, 12, 14, 2],
        ]);
        expect(spans({ startBeat: 8, endBeat: 20, loopEnabled: true, loopLength: 6 }, 8, 20)).toEqual([
            [0, 8, 8, 14, 6],
            [1, 14, 14, 20, 6],
        ]);
    });

    it('ends the last repeat of a looping fragment at the fragment end', () => {
        expect(spans({ startBeat: 6, endBeat: 11, loopEnabled: true, loopLength: 4 }, 6, 11)).toEqual([
            [0, 6, 8, 10, 4],
            [1, 10, 12, 11, 4],
        ]);
    });

    it('drops a sub-noise trailing overshoot repeat and snaps the final repeat end to fragment.endBeat', () => {
        const fragment = { startBeat: 0.3, endBeat: 0.9, loopEnabled: true, loopLength: 0.3 };
        expect(spans(fragment, 0.3, 0.9)).toEqual([
            [0, 0.3, 8, 0.6, 0.3],
            [1, 0.6, 8.3, 0.9, 0.3],
        ]);
        expect(frozenMidiTakeRepeatAt(firstPass, fragment, 0.8999999999999999)).toMatchObject({
            absoluteOccurrenceIndex: 1,
            startBeat: 0.6,
            endBeat: 0.9,
        });
    });

    it('finds the repeat sounding at a beat, and none outside the fragment', () => {
        const fragment = { startBeat: 9.5, endBeat: 17.5, loopEnabled: true, loopLength: 4 };
        expect(frozenMidiTakeRepeatAt(firstPass, fragment, 9)).toBeNull();
        expect(frozenMidiTakeRepeatAt(firstPass, fragment, 9.5)).toMatchObject({ absoluteOccurrenceIndex: 0 });
        expect(frozenMidiTakeRepeatAt(firstPass, fragment, 13.5)).toMatchObject({
            absoluteOccurrenceIndex: 1,
            startBeat: 13.5,
            passHeadBeat: 12,
        });
        expect(frozenMidiTakeRepeatAt(firstPass, fragment, 17.5)).toBeNull();
        expect(frozenMidiTakeRepeatAt(firstPass, { startBeat: 6, endBeat: 12 }, 6.5)).toMatchObject({
            absoluteOccurrenceIndex: 0,
            passHeadBeat: 8,
        });
    });
});

describe('frozen MIDI take occurrence origin', () => {
    it('counts from the depth capture recorded before the pass head', () => {
        expect(frozenMidiTakeOccurrenceOriginBeat({ ...firstPass, occurrenceOriginDepthBeats: 5 })).toBe(3);
    });

    it('counts a source saved without that depth from where its first source beat sounds', () => {
        // Source 2 sounds at the pass head 8, so source 0 sounds at 6: neither 8 nor 0.
        expect(frozenMidiTakeOccurrenceOriginBeat(firstPass)).toBe(6);
    });
});

describe('frozen MIDI take source beat', () => {
    it('matches timelineBeat - (passHeadBeat - sourceEntryBeat) bit-for-bit on non-dyadic beats', () => {
        const nonDyadic: FrozenMidiTakeSource = {
            ...firstPass,
            sourceEntryBeat: 0.1,
            sourceEndBeat: 4.1,
            phaseHeadBeat: 0.2,
            passLengthBeats: 4,
        };
        // 4/3 - (0.2 - 0.1) === 1.2333333333333332, whereas 0.1 + (4/3 - 0.2) === 1.2333333333333334.
        expect(frozenMidiTakeSourceBeat(nonDyadic, 4 / 3)).toBe(1.2333333333333332);
        // Explicit passHeadBeat overrides source.phaseHeadBeat and uses the exact same subtraction order.
        expect(frozenMidiTakeSourceBeat({ ...nonDyadic, phaseHeadBeat: 5 }, 0.7, 0.2)).toBe(0.6);
        expect(frozenMidiTakeSourceBeat({ ...nonDyadic, phaseHeadBeat: 5 }, 4 / 3, 0.2)).toBe(1.2333333333333332);
    });
});

describe('frozen MIDI take repeats on a triplet loop far along the timeline', () => {
    it('has one repeat per whole loop, the last ending at the fragment end up to rounding and within its loop', () => {
        // The pass count takes a remainder up to this for rounding.
        const clipLengthRoundingBeats = 4e-11;
        const mismatches: Array<{ startSteps: number; loopSteps: number; loops: number; counted: number }> = [];
        for (let startSteps = 0; startSteps < 6; startSteps++) {
            for (let loopSteps = 1; loopSteps <= 4; loopSteps++) {
                for (let loops = 2; loops <= 12; loops++) {
                    const fragment = {
                        startBeat: 10_000 + startSteps / 3,
                        endBeat: 10_000 + (startSteps + loops * loopSteps) / 3,
                        loopEnabled: true,
                        loopLength: loopSteps / 3,
                    };
                    const repeats = frozenMidiTakeRepeats(firstPass, fragment, fragment.startBeat, fragment.endBeat);
                    const last = repeats.at(-1);
                    const endsAtFragmentEnd =
                        last !== undefined && Math.abs(fragment.endBeat - last.endBeat) <= clipLengthRoundingBeats;
                    const staysInItsLoop = last !== undefined && last.endBeat <= last.startBeat + fragment.loopLength;
                    if (repeats.length !== loops || !endsAtFragmentEnd || !staysInItsLoop) {
                        mismatches.push({ startSteps, loopSteps, loops, counted: repeats.length });
                    }
                }
            }
        }
        expect(mismatches).toEqual([]);
    });
});
