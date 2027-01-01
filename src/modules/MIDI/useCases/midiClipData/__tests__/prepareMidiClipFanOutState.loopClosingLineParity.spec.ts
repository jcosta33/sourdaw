import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { EMPTY_STATE, note } from '../../../__tests__/prepareMidiClipFanOutStateFixtures';
import { midiStore } from '../../../stores/midiStore';
import { projectFrozenMidiTakeWindow } from '../../../stores/projectFrozenMidiTakeWindow';
import { prepareMidiClipFanOutState } from '../prepareMidiClipFanOutState';
import { projectClipControllerEvents } from '../projectClipControllerEvents';
import { projectMidiClipPlayback } from '../projectMidiClipPlayback';

describe('prepareMidiClipFanOutState', () => {
    beforeEach(() => {
        midiStore.set(EMPTY_STATE);
    });

    afterEach(() => {
        midiStore.set(EMPTY_STATE);
    });

    it('ignores float-overshoot zero-length trailing repeats on non-dyadic looped spans', () => {
        midiStore.set(EMPTY_STATE);
        const nonDyadicSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: { present: true, value: [note('n-1', 0.02, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 0.02, channel: 0 },
                        { id: 'cc-lift', controller: 64, value: 0, beat: 0.1, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 0.1,
            phaseHeadBeat: 0.1,
            passLengthBeats: 0.1,
            readEndBeat: 0.1,
        };

        // 0.4 - 0.1 = 0.30000000000000004 produces a 0-length 4th repeat [0.4, 0.4) before filtering.
        // Filtering overshoot repeats keeps the 3 real repeats and preserves the closing pedal lift at 0.1.
        const threeRepeatPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-non-dyadic-3',
                    frozenSource: nonDyadicSource,
                    fragmentStartBeat: 0.1,
                    fragmentEndBeat: 0.4,
                    loopEnabled: true,
                    loopLength: 0.1,
                },
            ],
        });
        expect(threeRepeatPlan).not.toBeNull();
        const ccs3 = threeRepeatPlan!.next.clips[1]!.data.controlChanges.value;
        expect(ccs3).toMatchObject([
            { controller: 64, value: 127, beat: 0.02 },
            { controller: 64, value: 0, beat: 0.1 },
        ]);
        const played3 = projectClipControllerEvents({
            controlChanges: ccs3,
            clip: { startBeat: 0.1, endBeat: 0.4, loopEnabled: true, loopLength: 0.1 },
            fromBeat: 0,
            toBeat: 1,
        });
        expect(played3.filter((move) => move.closesClip)).toMatchObject([{ controller: 64, value: 0, beat: 0.4 }]);
        expect(played3.filter((move) => !move.closesClip)).toHaveLength(3);

        // 0.4 - 0.3 = 0.10000000000000003 is a single repeat; filtering overshoot keeps repeats.length === 1
        // and preserves the closing lift at 0.1.
        const singleRepeatSource = { ...nonDyadicSource, phaseHeadBeat: 0.3 };
        const singleRepeatPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-non-dyadic-1',
                    frozenSource: singleRepeatSource,
                    fragmentStartBeat: 0.3,
                    fragmentEndBeat: 0.4,
                    loopEnabled: true,
                    loopLength: 0.1,
                },
            ],
        });
        expect(singleRepeatPlan).not.toBeNull();
        expect(singleRepeatPlan!.next.clips[1]!.data.controlChanges.value).toMatchObject([
            { controller: 64, value: 127, beat: 0.02 },
            { controller: 64, value: 0, beat: 0.1 },
        ]);
    });

    it('refuses non-empty sub-tolerance frozen control/bend windows and micro-fragments while allowing empty ones', () => {
        midiStore.set(EMPTY_STATE);

        // readStartBeat: 4 - 5e-10 on [0, 4) leaves a strictly non-empty sub-tolerance window [4 - 5e-10, 4):
        // pre-flatten emits carried CC 64 / pitch bend at headBeat, whereas post-flatten would drop them -> refuse.
        const subTolCcSource = {
            sourceClipId: 'orig-subtol-cc',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-sustain', controller: 64, value: 127, beat: 1, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 4 - 5e-10,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-subtol-cc',
                        frozenSource: subTolCcSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                ],
            })
        ).toBeNull();

        const subTolBendSource = {
            ...subTolCcSource,
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-carry', value: 2048, beat: 1, channel: 0 }],
                },
            },
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-subtol-pb',
                        frozenSource: subTolBendSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                ],
            })
        ).toBeNull();

        // Same sub-tolerance window with NO CCs or pitch bends emits nothing pre-flatten -> succeeds with empty rows.
        const subTolEmptySource = {
            ...subTolCcSource,
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
        };
        const subTolEmptyPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-subtol-empty',
                    frozenSource: subTolEmptySource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 4,
                },
            ],
        });
        expect(subTolEmptyPlan).not.toBeNull();
        expect(subTolEmptyPlan!.next.clips[1]!.data.controlChanges.value).toEqual([]);
        expect(subTolEmptyPlan!.next.clips[1]!.data.pitchBends.value).toEqual([]);

        // Unlooped micro-fragment [0, 5e-10) carrying CC 64 at beat -1: Pass 0 must stay retained and refuse.
        const microFragmentSource = {
            sourceClipId: 'orig-micro-frag',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-micro', controller: 64, value: 127, beat: -1, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-micro-cc',
                        frozenSource: microFragmentSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 5e-10,
                    },
                ],
            })
        ).toBeNull();
    });

    it('refuses partial final repeats, dropped trailing float-overshoot repeats, and closing-only sub-tolerance repeats that emit controls', () => {
        midiStore.set(EMPTY_STATE);

        // 1. Partial final repeat narrower than SAME_BEAT_TOLERANCE: [0, 6 + 5e-10) loopLength 4, readStartBeat 2,
        // carried CC 64 at 1. Repeat 0 [0, 4) is normal, while Repeat 1 [4, 6 + 5e-10) emits carried CC 64 pre-flatten -> refuse.
        const partialSubTolSource = {
            sourceClipId: 'orig-partial-subtol',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-partial', controller: 64, value: 127, beat: 1, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 2,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-partial-subtol',
                        frozenSource: partialSubTolSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 6 + 5e-10,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();

        // 2. Sub-SAME_BEAT_TOLERANCE trailing repeat (longer than the 4e-11 rounding limit) emitting controls:
        // [0.2, 1.1 + 5e-10) loopLength 0.3 has Repeat 3 starting at 1.1 < 1.1 + 5e-10.
        // The shared countClipLoopPasses takes only a remainder up to 4e-11 for rounding, so pre- and post-flatten keep Repeat 3
        // and emit carried CC 64 at [0.2, 0.5, 0.8, 1.1] identically -> lossless flatten.
        const overshootEmittingSource = {
            sourceClipId: 'orig-overshoot-emit',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-carry', controller: 64, value: 127, beat: 0.5, channel: 0 },
                        { id: 'cc-lift', controller: 64, value: 0, beat: 1.1, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 1,
            sourceEndBeat: 1.3,
            phaseHeadBeat: 0.2,
            passLengthBeats: 1,
        };
        const overshootPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-overshoot-emit',
                    frozenSource: overshootEmittingSource,
                    fragmentStartBeat: 0.2,
                    fragmentEndBeat: 1.1 + 5e-10,
                    loopEnabled: true,
                    loopLength: 0.3,
                },
            ],
        });
        expect(overshootPlan).not.toBeNull();
        const overshootCcs = overshootPlan!.next.clips.find((c) => c.clipId === 'frag-overshoot-emit')!.data
            .controlChanges.value;
        expect(
            projectClipControllerEvents({
                controlChanges: overshootCcs,
                clip: {
                    startBeat: 0.2,
                    endBeat: 1.1 + 5e-10,
                    midiOffsetBeats: 1,
                    loopEnabled: true,
                    loopLength: 0.3,
                },
                fromBeat: 0.2,
                toBeat: 1.1 + 5e-10,
            })
                .filter((event) => event.value === 127)
                .map((event) => event.beat)
        ).toEqual([0.2, 0.5, 0.8, 0.2 + 3 * 0.3]);
        // Exact decimal multiple [0.2, 1.1) drops the 1.11e-16 float-overshoot repeat and flattens losslessly.
        const exactOvershootPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-overshoot-exact',
                    frozenSource: overshootEmittingSource,
                    fragmentStartBeat: 0.2,
                    fragmentEndBeat: 1.1,
                    loopEnabled: true,
                    loopLength: 0.3,
                },
            ],
        });
        expect(exactOvershootPlan).not.toBeNull();
        const exactOvershootCcs = exactOvershootPlan!.next.clips.find((c) => c.clipId === 'frag-overshoot-exact')!.data
            .controlChanges.value;
        expect(
            projectClipControllerEvents({
                controlChanges: exactOvershootCcs,
                clip: {
                    startBeat: 0.2,
                    endBeat: 1.1,
                    midiOffsetBeats: 1,
                    loopEnabled: true,
                    loopLength: 0.3,
                },
                fromBeat: 0.2,
                toBeat: 1.1,
            })
                .filter((e) => e.value === 127)
                .map((e) => e.beat)
        ).toEqual([0.2, 0.5, 0.8]);

        // 3. Looped [0, 8) loopLength 4, readStartBeat 4 - 5e-10, readEndBeat 4, ONLY closing pedal lift at 4:
        // Repeat 0 emits nothing, while Repeat 1 (last) emits closingControlChanges -> refuses (kills P12 & P13).
        const closingOnlySubTolSource = {
            sourceClipId: 'orig-closing-subtol',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-closing-only', controller: 64, value: 0, beat: 4, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 4 - 5e-10,
            readEndBeat: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-closing-subtol',
                        frozenSource: closingOnlySubTolSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();
    });

    it('matches exact closing-line equality on non-dyadic and sub-tolerance readEndBeat, refuses sub-tolerance wrapped tails (P9), and ignores loopOriginBeat on frozen copies (P18)', () => {
        midiStore.set(EMPTY_STATE);

        // 1. Non-dyadic closing line: 4.1 + (0.2 - 0.1) is within SAME_BEAT_TOLERANCE of 4.2, so both
        // pre-flatten and post-flatten preserve the closing pedal lift at 4.1 -> 4.2.
        const nonDyadicClosingSource = {
            sourceClipId: 'orig-nondyadic-close',
            rows: {
                notes: { present: true, value: [note('n-1', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                        { id: 'cc-lift', controller: 64, value: 0, beat: 4.1, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0.1,
            sourceEndBeat: 4.1,
            phaseHeadBeat: 0.2,
            passLengthBeats: 4,
            readEndBeat: 4.1,
        };
        const nonDyadicClosingPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-nondyadic-close',
                    frozenSource: nonDyadicClosingSource,
                    fragmentStartBeat: 0.2,
                    fragmentEndBeat: 4.2,
                },
            ],
        });
        expect(nonDyadicClosingPlan).not.toBeNull();
        expect(nonDyadicClosingPlan!.next.clips[1]!.data.controlChanges.value).toMatchObject([
            { controller: 64, value: 127, beat: 1 },
            { controller: 64, value: 0, beat: 4.1 },
        ]);

        // 2. Sub-tolerance readEndBeat: 4 - 5e-10 is within SAME_BEAT_TOLERANCE of 4, so both pre-flatten
        // and post-flatten preserve the closing pedal lift at 4 - 5e-10 -> 4.
        const subTolClosingSource = {
            sourceClipId: 'orig-subtol-close',
            rows: {
                notes: { present: true, value: [note('n-1', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                        { id: 'cc-lift', controller: 64, value: 0, beat: 4 - 5e-10, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readEndBeat: 4 - 5e-10,
        };
        const subTolClosingPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-subtol-close',
                    frozenSource: subTolClosingSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 4,
                },
            ],
        });
        expect(subTolClosingPlan).not.toBeNull();
        expect(subTolClosingPlan!.next.clips[1]!.data.controlChanges.value).toMatchObject([
            { controller: 64, value: 127, beat: 1 },
            { controller: 64, value: 0, beat: 4 - 5e-10 },
        ]);

        // 3. P9: readStartBeat inside (loopEndSourceBeat - SAME_BEAT_TOLERANCE, loopEndSourceBeat) pushes a wrapped
        // tail onto 0.9 - 5e-10 where post-flatten drops it -> must refuse.
        const p9Source = {
            sourceClipId: 'orig-p9',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-p9', 0.5, 60), duration: 0.8 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 0.9,
            phaseHeadBeat: 0,
            passLengthBeats: 0.9,
            readStartBeat: 0.9 - 5e-10,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-p9',
                        frozenSource: p9Source,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 1.8,
                        loopEnabled: true,
                        loopLength: 0.9,
                    },
                ],
            })
        ).toBeNull();

        // 4. P18: frozen copy carrying a stale loopOriginBeat: 0 must ignore loopOriginBeat when projecting
        // post-flatten bends (matching pre-flatten recordedBeat 1.5 < 4, whereas honoring loopOriginBeat would
        // project recordedBeat 5.5 > 4 and falsely refuse clip-1).
        const p18FrozenSource = {
            sourceClipId: 'orig-p18',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-p18', value: -4096, beat: 1.5, channel: 0 }],
                },
            },
            sourceEntryBeat: 6,
            sourceEndBeat: 10,
            phaseHeadBeat: 6,
            passLengthBeats: 4,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-p18', 4, 60), duration: 7, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-p18-0',
                        frozenSource: p18FrozenSource,
                        fragmentStartBeat: 6,
                        fragmentEndBeat: 9,
                        loopEnabled: true,
                        loopLength: 4,
                        loopOriginBeat: 0,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-p18-1',
                        fragmentStartBeat: 9,
                        fragmentEndBeat: 13,
                        midiOffsetBeats: 9,
                    },
                ],
            })
        ).not.toBeNull();
    });

    it('unifies closing-line parity across collapsed partial repeats, dropped overshoot repeats, non-dyadic unbounded takes, and pre-readEnd last repeats', () => {
        midiStore.set(EMPTY_STATE);

        // 1. Collapsed partial last repeat via readStartBeat: Repeat 0 plays carried CC 64 = 0 at headBeat = 2,
        // while Repeat 1 ([4, 6), visibleStart 2 >= visibleEnd 2) is empty pre-flatten; post-flatten Pass 1 would
        // emit a phantom closing lift at beat 6 -> must refuse (both carried lift at 0.5 and native lift at 2).
        for (const liftBeat of [0.5, 2]) {
            const collapsedRepeatSource = {
                sourceClipId: `orig-collapsed-${liftBeat}`,
                rows: {
                    notes: { present: true, value: [note('n-1', 2.5, 60)] },
                    controlChanges: {
                        present: true,
                        value: [
                            { id: 'cc-lift', controller: 64, value: 0, beat: liftBeat, channel: 0 },
                            { id: 'cc-press', controller: 64, value: 127, beat: 3, channel: 0 },
                        ],
                    },
                    pitchBends: { present: false, value: [] },
                },
                sourceEntryBeat: 0,
                sourceEndBeat: 4,
                phaseHeadBeat: 0,
                passLengthBeats: 4,
                readStartBeat: 2,
            };
            expect(
                prepareMidiClipFanOutState({
                    sourceClipIds: ['host-clip'],
                    copies: [
                        {
                            sourceClipId: 'host-clip',
                            targetClipId: 'frag-collapsed',
                            frozenSource: collapsedRepeatSource,
                            fragmentStartBeat: 0,
                            fragmentEndBeat: 6,
                            loopEnabled: true,
                            loopLength: 4,
                        },
                    ],
                })
            ).toBeNull();
        }
        // Positive control: replacing the lift with a non-lift press allows flattening cleanly.
        const collapsedNonLiftSource = {
            sourceClipId: 'orig-collapsed-press',
            rows: {
                notes: { present: true, value: [note('n-1', 2.5, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 0.5, channel: 0 },
                        { id: 'cc-mod', controller: 1, value: 64, beat: 3, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 2,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-collapsed-ok',
                        frozenSource: collapsedNonLiftSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 6,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).not.toBeNull();

        // 2. Dropped trailing float-overshoot repeat: [0, 8 + 5e-10) drops Repeat 2 ([8, 8 + 5e-10)), so pre-flatten
        // Repeat 1 has no closing line; post-flatten promotes Pass 1 to closing pass, so cc-lift at 4 must be filtered.
        const overshootLiftSource = {
            sourceClipId: 'orig-overshoot-lift',
            rows: {
                notes: { present: true, value: [note('n-1', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                        { id: 'cc-lift', controller: 64, value: 0, beat: 4, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        const overshootLiftPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-overshoot-lift',
                    frozenSource: overshootLiftSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 8 + 5e-10,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(overshootLiftPlan).not.toBeNull();
        expect(overshootLiftPlan!.next.clips[1]!.data.controlChanges.value).toMatchObject([
            { controller: 64, value: 127, beat: 1 },
        ]);

        // 3. Non-dyadic frozen take without readEndBeat (and with readEndBeat > lastRepeatEndInSource):
        // 3 + (1 - 1/3) is within SAME_BEAT_TOLERANCE of 11/3, so both pre-flatten and post-flatten preserve cc-lift at 3.
        for (const readEndBeat of [undefined, 5]) {
            const baseSource = {
                sourceClipId: `orig-nondyadic-unbounded-${readEndBeat ?? 'none'}`,
                rows: {
                    notes: { present: true, value: [note('n-1', 1, 60)] },
                    controlChanges: {
                        present: true,
                        value: [
                            { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                            { id: 'cc-lift', controller: 64, value: 0, beat: 3, channel: 0 },
                        ],
                    },
                    pitchBends: { present: false, value: [] },
                },
                sourceEntryBeat: 1 / 3,
                sourceEndBeat: 10 / 3,
                phaseHeadBeat: 1,
                passLengthBeats: 4,
            };
            const nonDyadicUnboundedSource = readEndBeat === undefined ? baseSource : { ...baseSource, readEndBeat };
            const plan = prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-nondyadic-unbounded',
                        frozenSource: nonDyadicUnboundedSource,
                        fragmentStartBeat: 1,
                        fragmentEndBeat: 11 / 3,
                    },
                ],
            });
            expect(plan).not.toBeNull();
            expect(plan!.next.clips[1]!.data.controlChanges.value).toMatchObject([
                { controller: 64, value: 127, beat: 1 },
                { controller: 64, value: 0, beat: 3 },
            ]);
        }

        // 4. Defect 5: lastRepeat ends strictly before readEndBeat (3 < 3.5), so cc-lift at 3.5 is inaudible on
        // both repeats pre-flatten -> must NOT falsely refuse and must drop cc-lift at 3.5.
        const preReadEndLastRepeatSource = {
            sourceClipId: 'orig-pre-readend-last',
            rows: {
                notes: { present: true, value: [note('n-1', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                        { id: 'cc-lift', controller: 64, value: 0, beat: 3.5, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readEndBeat: 3.5,
        };
        const preReadEndPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-pre-readend',
                    frozenSource: preReadEndLastRepeatSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 7,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(preReadEndPlan).not.toBeNull();
        expect(preReadEndPlan!.next.clips[1]!.data.controlChanges.value).toMatchObject([
            { controller: 64, value: 127, beat: 1 },
        ]);
    });

    it('breaks sub-tolerance non-dyadic bend ties by clipOrder and drops sub-tolerance CCs and bends at readEndBeat (D6)', () => {
        // 1. Sub-tolerance clipOrder tie-breaking: Copy 0 emits pb-0 at 20/3 (6.666666666666667), Copy 1 (frozen)
        // emits pb-1 at 4 + (3 - 1/3) = 6.666666666666666 (1 ULP earlier). Same sample frame -> clipOrder 1 wins!
        // Pre-flatten pb-1 recordedBeat = 1 + (3 - 1/3) = 3.667 < ownBendBeat (5) -> note wins.
        // Post-flatten pb-1 recordedBeat = 6.666 > ownBendBeat (5) -> channel wins -> must refuse!
        const nonDyadicFrozenTieSource = {
            sourceClipId: 'orig-tie-1',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-1', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 1 / 3,
            sourceEndBeat: 13 / 3,
            phaseHeadBeat: 3,
            passLengthBeats: 4,
            readStartBeat: 4,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [],
                'clip-2': [{ ...note('n-tie', 5, 60), duration: 4, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [{ id: 'pb-0', value: 4096, beat: 20 / 3, channel: 0 }],
                'clip-1': [],
                'clip-2': [],
            },
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1', 'clip-2'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-tie-0',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 10,
                        midiOffsetBeats: 0,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-tie-1',
                        frozenSource: nonDyadicFrozenTieSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 10,
                    },
                    {
                        sourceClipId: 'clip-2',
                        targetClipId: 'frag-tie-2',
                        fragmentStartBeat: 7,
                        fragmentEndBeat: 10,
                        midiOffsetBeats: 7,
                    },
                ],
            })
        ).toBeNull();

        // Positive control: when Copy 2's note starts at 7 (ownBendBeat = 7 > 6.667), note wins both before & after.
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [],
                'clip-2': [{ ...note('n-tie-ok', 7, 60), duration: 2, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [{ id: 'pb-0', value: 4096, beat: 20 / 3, channel: 0 }],
                'clip-1': [],
                'clip-2': [],
            },
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1', 'clip-2'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-tie-0',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 10,
                        midiOffsetBeats: 0,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-tie-1',
                        frozenSource: nonDyadicFrozenTieSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 10,
                    },
                    {
                        sourceClipId: 'clip-2',
                        targetClipId: 'frag-tie-2',
                        fragmentStartBeat: 7,
                        fragmentEndBeat: 10,
                        midiOffsetBeats: 7,
                    },
                ],
            })
        ).not.toBeNull();

        // 2. Probe D6: non-lift CC and pitch bend within SAME_BEAT_TOLERANCE below readEndBeat must both be dropped.
        midiStore.set(EMPTY_STATE);
        const d6Source = {
            sourceClipId: 'orig-d6',
            rows: {
                notes: { present: true, value: [note('n-d6', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-keep', controller: 74, value: 40, beat: 1, channel: 0 },
                        { id: 'cc-subtol-end', controller: 74, value: 99, beat: 7 - 5e-10, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [
                        { id: 'pb-keep', value: 1024, beat: 1, channel: 0 },
                        { id: 'pb-subtol-end', value: -2048, beat: 7 - 5e-10, channel: 0 },
                    ],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readEndBeat: 7,
        };
        const d6Plan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-d6',
                    frozenSource: d6Source,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 8,
                },
            ],
        });
        expect(d6Plan).not.toBeNull();
        expect(d6Plan!.next.clips[1]!.data.controlChanges.value).toMatchObject([
            { controller: 74, value: 40, beat: 1 },
        ]);
        expect(d6Plan!.next.clips[1]!.data.pitchBends.value).toMatchObject([{ value: 1024, beat: 1 }]);
    });

    it('anchors closing-line parity on lastVisibleEnd when readEndBeat sits within (0, 2 * SAME_BEAT_TOLERANCE) past it', () => {
        midiStore.set(EMPTY_STATE);

        // 1a. Silent-drop guard (both fast path and projectRowsAtSourceHead path):
        // lastVisibleEnd = 4, readEndBeat = 4 + 1.5e-9, cc-lift at 4 + 5e-10.
        // Pre-flatten emits closing lift at 4; post-flatten must retain it.
        for (const readStartBeat of [undefined, 0.5]) {
            const baseSource = {
                sourceClipId: `orig-anchor-keep-${readStartBeat ?? 'fast'}`,
                rows: {
                    notes: { present: true, value: [note('n-1', 1, 60)] },
                    controlChanges: {
                        present: true,
                        value: [
                            { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                            { id: 'cc-lift', controller: 64, value: 0, beat: 4 + 5e-10, channel: 0 },
                        ],
                    },
                    pitchBends: { present: false, value: [] },
                },
                sourceEntryBeat: 0,
                sourceEndBeat: 4,
                phaseHeadBeat: 0,
                passLengthBeats: 4,
                readEndBeat: 4 + 1.5e-9,
            };
            const source = readStartBeat === undefined ? baseSource : { ...baseSource, readStartBeat };
            const plan = prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-anchor-keep',
                        frozenSource: source,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                ],
            });
            expect(plan).not.toBeNull();
            const played = projectClipControllerEvents({
                controlChanges: plan!.next.clips[1]!.data.controlChanges.value,
                clip: { startBeat: 0, endBeat: 4, midiOffsetBeats: 0 },
                fromBeat: Number.NEGATIVE_INFINITY,
                toBeat: 4,
            });
            expect(played.filter((move) => move.closesClip)).toMatchObject([{ controller: 64, value: 0, beat: 4 }]);
        }

        // 1b. Fabricated-lift guard (both fast path and projectRowsAtSourceHead path):
        // lastVisibleEnd = 4, readEndBeat = 4 + 5e-10, cc-lift at 4 + 1.2e-9 (> lastVisibleEnd + tol).
        // Pre-flatten drops cc-lift; post-flatten must NOT keep or relocate it onto the closing line.
        for (const readStartBeat of [undefined, 0.5]) {
            const baseSource = {
                sourceClipId: `orig-anchor-drop-${readStartBeat ?? 'fast'}`,
                rows: {
                    notes: { present: true, value: [note('n-1', 1, 60)] },
                    controlChanges: {
                        present: true,
                        value: [
                            { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                            { id: 'cc-lift', controller: 64, value: 0, beat: 4 + 1.2e-9, channel: 0 },
                        ],
                    },
                    pitchBends: { present: false, value: [] },
                },
                sourceEntryBeat: 0,
                sourceEndBeat: 4,
                phaseHeadBeat: 0,
                passLengthBeats: 4,
                readEndBeat: 4 + 5e-10,
            };
            const source = readStartBeat === undefined ? baseSource : { ...baseSource, readStartBeat };
            const plan = prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-anchor-drop',
                        frozenSource: source,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                ],
            });
            expect(plan).not.toBeNull();
            expect(plan!.next.clips[1]!.data.controlChanges.value).toMatchObject([
                { controller: 64, value: 127, beat: 1 },
            ]);
        }

        // 1c. Mid-loop conflict anchored on lastVisibleEnd = 2 vs readEndBeat = 2 + 1.5e-9:
        // cc-lift at 2 + 5e-10 is dropped on Repeat 0 pre-flatten yet closes Repeat 1 -> must refuse.
        const midLoopAnchorConflictSource = {
            sourceClipId: 'orig-midloop-anchor-conflict',
            rows: {
                notes: { present: true, value: [note('n-1', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                        { id: 'cc-lift', controller: 64, value: 0, beat: 2 + 5e-10, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readEndBeat: 2 + 1.5e-9,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-midloop-anchor-conflict',
                        frozenSource: midLoopAnchorConflictSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 6,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();

        // Conversely, readEndBeat = 2 + 5e-10 with cc-lift at 2 + 1.2e-9 (> lastVisibleEnd + tol) is
        // inaudible on both repeats pre-flatten -> flattens cleanly and drops cc-lift.
        const midLoopAnchorCleanSource = {
            ...midLoopAnchorConflictSource,
            sourceClipId: 'orig-midloop-anchor-clean',
            rows: {
                ...midLoopAnchorConflictSource.rows,
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                        { id: 'cc-lift', controller: 64, value: 0, beat: 2 + 1.2e-9, channel: 0 },
                    ],
                },
            },
            readEndBeat: 2 + 5e-10,
        };
        const midLoopCleanPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-midloop-anchor-clean',
                    frozenSource: midLoopAnchorCleanSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 6,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(midLoopCleanPlan).not.toBeNull();
        expect(midLoopCleanPlan!.next.clips[1]!.data.controlChanges.value).toMatchObject([
            { controller: 64, value: 127, beat: 1 },
        ]);
    });

    it('guards dropped-repeat closing lifts, Pass-0 audible lifts under tolerance-capped readEndBeat, and same-clip dual-lane bend ties (E2c)', () => {
        midiStore.set(EMPTY_STATE);

        // 1. Sub-tolerance window where only the dropped trailing repeat [4, 4 + 5e-10) emits a closing pedal lift:
        // must refuse rather than silently dropping the closing sustain lift.
        const droppedRepeatClosingLiftSource = {
            sourceClipId: 'orig-dropped-closing-lift',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-lift-subtol', controller: 64, value: 0, beat: 5e-10, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readEndBeat: 5e-10,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-dropped-closing-lift',
                        frozenSource: droppedRepeatClosingLiftSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4 + 5e-10,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();

        // 2. Audible pedal lift when readEndBeat caps maxWindowEnd inside (lastRepeatEndInSource, lastRepeatEndInSource + tol]:
        // fragment [0, 14/3), loopLength 4, sourceEntryBeat 10/3, phaseHeadBeat 0 -> lastRepeatEndInSource = 4;
        // Repeat 1 grants closingLineBeat within SAME_BEAT_TOLERANCE, matching Repeat 0 and post-flatten ([press, lift]).
        const pass0AudibleLiftSource = {
            sourceClipId: 'orig-pass0-audible-lift',
            rows: {
                notes: { present: true, value: [note('n-1', 3.5, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 3.5, channel: 0 },
                        { id: 'cc-lift-pass0', controller: 64, value: 0, beat: 4 - 8e-10, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 10 / 3,
            sourceEndBeat: 22 / 3,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readEndBeat: 4 + 5e-10,
        };
        const pass0AudibleLiftPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-pass0-audible-lift',
                    frozenSource: pass0AudibleLiftSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 14 / 3,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(pass0AudibleLiftPlan).not.toBeNull();
        expect(pass0AudibleLiftPlan!.next.clips[1]!.data.controlChanges.value).toMatchObject([
            { controller: 64, value: 127, beat: 3.5 },
            { controller: 64, value: 0, beat: 4 - 8e-10 },
        ]);

        // Moving the lift to 4 - 2e-10 makes it inaudible on Repeat 0 (>= readEndBeat - 1e-9) while still closing
        // Repeat 1 within SAME_BEAT_TOLERANCE, which cannot flatten onto one un-read-bounded looped clip -> must refuse.
        const pass0InaudibleLiftSource = {
            ...pass0AudibleLiftSource,
            sourceClipId: 'orig-pass0-inaudible-lift',
            rows: {
                ...pass0AudibleLiftSource.rows,
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 3.5, channel: 0 },
                        { id: 'cc-lift-inaudible', controller: 64, value: 0, beat: 4 - 2e-10, channel: 0 },
                    ],
                },
            },
        };
        const pass0CleanPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-pass0-inaudible-lift',
                    frozenSource: pass0InaudibleLiftSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 14 / 3,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(pass0CleanPlan).toBeNull();

        // 3. Probe E2c: same-clip dual-lane carry onto readStartBeat = 4:
        // unscoped drawn bend at beat 1 (< ownBendBeat 2) + channelScoped wheel bend at beat 3 (> ownBendBeat 2)
        // both land on headBeat = 4 with identical clipOrder = 0. Later row must supersede earlier row (`>=`, not `>`),
        // so pre-flatten channel owns the bend (3 > 2) while post-flatten clipped note owns it (4 <= 4 + tol) -> must refuse!
        const sameClipDualLaneCarrySource = {
            sourceClipId: 'orig-same-clip-tie',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-cross', 2, 60), duration: 6, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [
                        { id: 'pb-drawn-1', value: -4096, beat: 1, channel: 0 },
                        { id: 'pb-wheel-3', value: 4096, beat: 3, channel: 0, channelScoped: true },
                    ],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-same-clip-tie',
                        frozenSource: sameClipDualLaneCarrySource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).toBeNull();
    });

    it('strips sub-tolerance overshoot closing lifts on multi-repeat loops (9d) and projects triplet exact readStartBeat overhangs cleanly', () => {
        midiStore.set(EMPTY_STATE);

        // 1. Probe 9d: multi-repeat looped fragment [0, 8 + 5e-10) with dropped trailing overshoot repeat and
        // cc-lift at 4 - 5e-10 inside [maxWindowEnd - SAME_BEAT_TOLERANCE, maxWindowEnd) is inaudible on
        // Repeat 0 and has no pre-flatten closing line -> must flatten cleanly with cc-lift stripped.
        const probe9dSource = {
            sourceClipId: 'orig-probe-9d',
            rows: {
                notes: { present: true, value: [note('n-1', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                        { id: 'cc-lift-subtol', controller: 64, value: 0, beat: 4 - 5e-10, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        const probe9dPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-probe-9d',
                    frozenSource: probe9dSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 8 + 5e-10,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(probe9dPlan).not.toBeNull();
        expect(probe9dPlan!.next.clips[1]!.data.controlChanges.value).toMatchObject([
            { controller: 64, value: 127, beat: 1 },
        ]);

        // 2. Item 1 (strict hasReadStartOverhang on natural triplet grid):
        // sourceEntryBeat = 1/3, phaseHeadBeat = 2/3, fragmentStartBeat = 4 + 1/3 ->
        // fragmentStartInSource = 3.9999999999999996 < readStartBeat (4) by 1 ULP (< SAME_BEAT_TOLERANCE).
        // Pre-flatten masks cc-before (at 3.9999999999999996) behind cc-at-head (at 4); post-flatten must NOT
        // leak cc-before through the fast path.
        const tripletOverhangSource = {
            sourceClipId: 'orig-triplet-overhang',
            rows: {
                notes: { present: true, value: [note('n-1', 5, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-before', controller: 7, value: 60, beat: 4 + 1 / 3 - (2 / 3 - 1 / 3), channel: 0 },
                        { id: 'cc-at-head', controller: 7, value: 100, beat: 4, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 1 / 3,
            sourceEndBeat: 13 / 3,
            phaseHeadBeat: 2 / 3,
            passLengthBeats: 4,
            readStartBeat: 4,
        };
        const tripletOverhangPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-triplet-overhang',
                    frozenSource: tripletOverhangSource,
                    fragmentStartBeat: 4 + 1 / 3,
                    fragmentEndBeat: 8 + 1 / 3,
                },
            ],
        });
        expect(tripletOverhangPlan).not.toBeNull();
        const postTripletCcs = projectClipControllerEvents({
            controlChanges: tripletOverhangPlan!.next.clips[1]!.data.controlChanges.value,
            clip: {
                startBeat: 4 + 1 / 3,
                endBeat: 8 + 1 / 3,
                midiOffsetBeats: 4 + 1 / 3 - (2 / 3 - 1 / 3),
            },
            fromBeat: Number.NEGATIVE_INFINITY,
            toBeat: 8 + 1 / 3,
        });
        expect(postTripletCcs.map(({ controller, value }) => ({ controller, value }))).toEqual([
            { controller: 7, value: 100 },
        ]);
    });

    it('guards triplet +/- SAME_BEAT_TOLERANCE windows, spanless closing lifts, Probe 17 closing-line rewrites, and Probes 23/27 bend tolerances', () => {
        midiStore.set(EMPTY_STATE);

        // 1. Item 2a (line 499): single-repeat triplet where fragmentStartInSource + (end - start) rounds 1 ULP
        // below end - beatOffset (2.6666666666666665 < 2.666666666666667), so readStartBeat = 2.6666666666666665
        // gives headBeat === maxWindowEnd while projectFrozenMidiTakeWindow still emits carried CC 64 -> must refuse.
        const tripletLine499Source = {
            sourceClipId: 'orig-triplet-499',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-carry', controller: 64, value: 127, beat: 1, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 1 / 3,
            sourceEndBeat: 13 / 3,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 1 / 3 - (0 - 1 / 3) + (7 / 3 - 1 / 3),
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-triplet-499',
                        frozenSource: tripletLine499Source,
                        fragmentStartBeat: 1 / 3,
                        fragmentEndBeat: 7 / 3,
                    },
                ],
            })
        ).toBeNull();

        // 2. Item 2b (line 373): looped triplet [2/3, 5), loopLength 4, sourceEntryBeat 2/3, phaseHeadBeat 1 ->
        // lastRepeatEndInSource = 0.6666666666666663 < lastRepeat.endBeat - bo1 = 0.666666666666667.
        // With readStartBeat = lastRepeatEndInSource, headBeat === lastWindowEnd while Repeat 1 still emits carried CC -> must refuse.
        const tripletLine373ReadStart = 2 / 3 - (1 - 2 / 3) + (5 - (2 / 3 + 4));
        const tripletLine373Source = {
            sourceClipId: 'orig-triplet-373',
            rows: {
                notes: { present: true, value: [note('n-1', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-carry-r1', controller: 64, value: 127, beat: 0.2, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 2 / 3,
            sourceEndBeat: 14 / 3,
            phaseHeadBeat: 1,
            passLengthBeats: 4,
            readStartBeat: tripletLine373ReadStart,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-triplet-373',
                        frozenSource: tripletLine373Source,
                        fragmentStartBeat: 2 / 3,
                        fragmentEndBeat: 5,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();

        // 3. Item 3 (spanless closing-line pedal lift within SAME_BEAT_TOLERANCE of readEnd):
        const spanlessClosingLiftSource = {
            sourceClipId: 'orig-spanless-closing-lift',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-lift-end', controller: 64, value: 0, beat: 2 + 8e-10, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 2,
            readEndBeat: 2 + 5e-10,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-spanless-closing-lift',
                        frozenSource: spanlessClosingLiftSource,
                    },
                ],
            })
        ).toBeNull();
        // Positive control: a non-lift CC at 2 + 8e-10 (>= readEnd) is inaudible -> allows with empty CCs.
        const spanlessNonLiftAfterSource = {
            ...spanlessClosingLiftSource,
            sourceClipId: 'orig-spanless-nonlift-after',
            rows: {
                ...spanlessClosingLiftSource.rows,
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-press-after', controller: 64, value: 127, beat: 2 + 8e-10, channel: 0 }],
                },
            },
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-spanless-nonlift-after',
                        frozenSource: spanlessNonLiftAfterSource,
                    },
                ],
            })
        ).not.toBeNull();

        // 4. Item 4 (Probe 17): projectRowsAtSourceHead must rewrite closingCcs onto closingLineBeat so a lift
        // at lastVisibleEnd - SAME_BEAT_TOLERANCE + Number.EPSILON survives a +1 ULP shift to post-flatten visibleEndBeat.
        const probe17LastVisibleEnd = 4 / 3 - (0.2 - 0.1);
        const probe17LiftBeat = probe17LastVisibleEnd - 1e-9 + Number.EPSILON;
        const probe17Source = {
            sourceClipId: 'orig-probe-17',
            rows: {
                notes: { present: true, value: [note('n-1', 0.6, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 0.6, channel: 0 },
                        { id: 'cc-lift', controller: 64, value: 0, beat: probe17LiftBeat, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0.1,
            sourceEndBeat: 4.1,
            phaseHeadBeat: 0.2,
            passLengthBeats: 4,
            readStartBeat: 0.5,
            readEndBeat: probe17LastVisibleEnd,
        };
        const probe17Plan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-probe-17',
                    frozenSource: probe17Source,
                    fragmentStartBeat: 1 / 3,
                    fragmentEndBeat: 4 / 3,
                },
            ],
        });
        expect(probe17Plan).not.toBeNull();
        const probe17Played = projectClipControllerEvents({
            controlChanges: probe17Plan!.next.clips[1]!.data.controlChanges.value,
            clip: {
                startBeat: 1 / 3,
                endBeat: 4 / 3,
                midiOffsetBeats: 1 / 3 - (0.2 - 0.1),
            },
            fromBeat: Number.NEGATIVE_INFINITY,
            toBeat: 4 / 3,
        });
        expect(probe17Played.filter((move) => move.closesClip)).toMatchObject([
            { controller: 64, value: 0, beat: 4 / 3 },
        ]);

        // 5. Item 5 (Probe 27) & Item 6 (Probe 23): Copy 0 frozen take collapses pb-0 (recorded at beat 1) onto
        // headBeat = 4 + 5e-10 (within (0, SAME_BEAT_TOLERANCE] after Copy 1's note onset at beat 4).
        const bendTolFrozenSource = {
            sourceClipId: 'orig-bend-tol',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-0', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 4 + 5e-10,
        };

        // Probe 27: cropped note starting at 2 (ownBendBeat = 2, sounding at 4) flips from note-owned (1 <= 2)
        // to channel-owned (4 + 5e-10 > 2) because bend.beat = 4 + 5e-10 <= atBeat (4) + SAME_BEAT_TOLERANCE -> refuses.
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-probe-27', 2, 60), duration: 4, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-p27-0',
                        frozenSource: bendTolFrozenSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-p27-1',
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                        midiOffsetBeats: 4,
                    },
                ],
            })
        ).toBeNull();

        // Probe 23: uncropped note starting at 4 (ownBendBeat = 4) stays note-owned both pre-flatten (1 <= 4)
        // and post-flatten (4 + 5e-10 <= 4 + SAME_BEAT_TOLERANCE) -> lossless, must NOT refuse.
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-probe-23', 4, 60), duration: 2, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-p23-0',
                        frozenSource: bendTolFrozenSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-p23-1',
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                        midiOffsetBeats: 4,
                    },
                ],
            })
        ).not.toBeNull();
    });

    it('checks interior repeats on non-dyadic sub-tolerance loops and closes remaining tolerance and loopOriginBeat probes', () => {
        midiStore.set(EMPTY_STATE);

        // 1. Interior repeat on 3-repeat non-dyadic loop [0.1, 1.9), loopLength 0.6, readEndBeat = 0.1:
        // sourceWindowAt anchors Repeat 1 to sourceEntryBeat = 0.1 (no -1 ULP drift), so all three repeats are empty
        // and flatten losslessly with empty controls.
        const interiorRepeatSubTolSource = {
            sourceClipId: 'orig-interior-repeat',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-carry', controller: 64, value: 127, beat: 0, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0.1,
            sourceEndBeat: 0.7,
            phaseHeadBeat: 0.1,
            passLengthBeats: 0.6,
            readEndBeat: 0.1,
        };
        const interiorRepeatPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-interior-repeat',
                    frozenSource: interiorRepeatSubTolSource,
                    fragmentStartBeat: 0.1,
                    fragmentEndBeat: 1.9,
                    loopEnabled: true,
                    loopLength: 0.6,
                },
            ],
        });
        expect(interiorRepeatPlan).not.toBeNull();
        expect(interiorRepeatPlan!.next.clips[1]!.data.controlChanges.value).toEqual([]);

        // 2. Finding 1 (`row.beat >= readEndCutoff` in hasMidLoopClosingLiftConflict):
        // fragment [0, 6), loopLength 4, readEndBeat 3, sustain lift at beat 2 (< readEndCutoff = 3 - 1e-9)
        // plays on Repeat 0 both before and after flatten AND closes Repeat 1 -> lossless, must succeed.
        const midLoopAudibleLiftSource = {
            sourceClipId: 'orig-midloop-audible',
            rows: {
                notes: { present: true, value: [note('n-1', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 1, channel: 0 },
                        { id: 'cc-lift-2', controller: 64, value: 0, beat: 2, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readEndBeat: 3,
        };
        const midLoopAudiblePlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-midloop-audible',
                    frozenSource: midLoopAudibleLiftSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 6,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(midLoopAudiblePlan).not.toBeNull();
        const midLoopPlayed = projectClipControllerEvents({
            controlChanges: midLoopAudiblePlan!.next.clips[1]!.data.controlChanges.value,
            clip: { startBeat: 0, endBeat: 6, midiOffsetBeats: 0, loopEnabled: true, loopLength: 4 },
            fromBeat: Number.NEGATIVE_INFINITY,
            toBeat: 6,
        });
        expect(
            midLoopPlayed.map(({ controller, value, beat, closesClip }) => ({ controller, value, beat, closesClip }))
        ).toEqual([
            { controller: 64, value: 127, beat: 1, closesClip: false },
            { controller: 64, value: 0, beat: 2, closesClip: false },
            { controller: 64, value: 127, beat: 5, closesClip: false },
            { controller: 64, value: 0, beat: 6, closesClip: true },
        ]);

        // 3. Finding 2 (`rpnBeforeHead` strict `row.beat < headBeat`):
        // RPN 0 (bend range = 12) sits AT headBeat = 2 alongside a pitch bend at beat 3 (same range 12) ->
        // must succeed without duplicating the 3 at-head RPN rows via syntheticRpns.
        const rpnAtHeadSource = {
            sourceClipId: 'orig-rpn-at-head',
            rows: {
                notes: { present: true, value: [note('n-1', 2.5, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-msb', controller: 101, value: 0, beat: 2, channel: 0 },
                        { id: 'rpn-lsb', controller: 100, value: 0, beat: 2, channel: 0 },
                        { id: 'rpn-val', controller: 6, value: 12, beat: 2, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-after', value: 4096, beat: 3, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 2,
        };
        const rpnAtHeadPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-rpn-at-head',
                    frozenSource: rpnAtHeadSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 8,
                },
            ],
        });
        expect(rpnAtHeadPlan).not.toBeNull();
        expect(rpnAtHeadPlan!.next.clips[1]!.data.controlChanges.value).toHaveLength(3);

        // 4. Finding 3 (`+ SAME_BEAT_TOLERANCE` in `headBeat > maxWindowEnd + SAME_BEAT_TOLERANCE`):
        // fragment [0.1, 2.5), loopLength 0.6 -> maxWindowEnd = 0.7, Repeat 3 visibleEndBeat = 0.7000000000000002.
        // With readStartBeat = 0.7000000000000001 (> maxWindowEnd by 1 ULP, within SAME_BEAT_TOLERANCE),
        // Repeat 3 opens a non-empty window and emits carried CC 64 -> must refuse.
        const headAboveMaxWindowSource = {
            sourceClipId: 'orig-head-above-max',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-carry', controller: 64, value: 127, beat: 0, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0.1,
            sourceEndBeat: 0.7,
            phaseHeadBeat: 0.1,
            passLengthBeats: 0.6,
            readStartBeat: 0.7000000000000001,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-head-above-max',
                        frozenSource: headAboveMaxWindowSource,
                        fragmentStartBeat: 0.1,
                        fragmentEndBeat: 2.5,
                        loopEnabled: true,
                        loopLength: 0.6,
                    },
                ],
            })
        ).toBeNull();

        // 5. Finding 4 (positive side `headBeat > lastWindowEnd` of `Math.abs(headBeat - lastWindowEnd) <= tol`):
        // looped triplet [2/3, 5), loopLength 4 -> lastWindowEnd = 0.6666666666666663, Repeat 1 visibleEnd = 0.666666666666667.
        // With readStartBeat = 0.6666666666666666 (> lastWindowEnd), Repeat 1 still emits carried CC -> must refuse.
        const headAboveLastWindowSource = {
            sourceClipId: 'orig-head-above-last',
            rows: {
                notes: { present: true, value: [note('n-1', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-carry-r1', controller: 64, value: 127, beat: 0.2, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 2 / 3,
            sourceEndBeat: 14 / 3,
            phaseHeadBeat: 1,
            passLengthBeats: 4,
            readStartBeat: 0.6666666666666666,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-head-above-last',
                        frozenSource: headAboveLastWindowSource,
                        fragmentStartBeat: 2 / 3,
                        fragmentEndBeat: 5,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();

        // 6. Finding 5 (empty spanless `headBeat >= readEnd` guard):
        // Spanless copy with sourceEntryBeat = 2 === readEndBeat = 2 (empty window) and earlier CC/bend at beat 1
        // must flatten cleanly with empty controls rather than falsely refusing.
        const emptySpanlessSource = {
            sourceClipId: 'orig-empty-spanless',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-1', controller: 64, value: 127, beat: 1, channel: 0 }],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-1', value: 2048, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 2,
            sourceEndBeat: 6,
            phaseHeadBeat: 2,
            passLengthBeats: 4,
            readEndBeat: 2,
        };
        const emptySpanlessPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-empty-spanless',
                    frozenSource: emptySpanlessSource,
                },
            ],
        });
        expect(emptySpanlessPlan).not.toBeNull();
        expect(emptySpanlessPlan!.next.clips[1]!.data.controlChanges.value).toEqual([]);
        expect(emptySpanlessPlan!.next.clips[1]!.data.pitchBends.value).toEqual([]);

        // 7. Finding 6 (`projectNonFrozenOwnBends` forwards `loopOriginBeat`):
        // Copy 0 (frozen [0, 8), readStartBeat 7.5) collapses pb-0 (beat 1) onto 7.5.
        // Copy 1 (non-frozen [6, 12), loopLength 4, loopOriginBeat 4, midiOffsetBeats 2) has its own bend at
        // source beat 0 (fires at timeline beat 8.0 on Pass 1, masking Copy 0's bend at 7.5 before the wrapped
        // tail of note `n-wrap` at 8.0 with ownBendBeat 7.0) -> lossless, must NOT falsely refuse.
        const maskedFrozenSource = {
            sourceClipId: 'orig-masked-by-origin',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-0', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 7.5,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-wrap', 3, 60), duration: 2, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [],
                'clip-1': [{ id: 'pb-own-0', value: 4096, beat: 0, channel: 0 }],
            },
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-origin-0',
                        frozenSource: maskedFrozenSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-origin-1',
                        fragmentStartBeat: 6,
                        fragmentEndBeat: 12,
                        midiOffsetBeats: 2,
                        loopEnabled: true,
                        loopLength: 4,
                        loopOriginBeat: 4,
                    },
                ],
            })
        ).not.toBeNull();
    });

    it('preserves lossless sub-tolerance loop-end closing lifts and closing-only partial final repeats', () => {
        // 1. Finding 1: readEndBeat = 4 - 1.5e-9 on [0, 8 - 1.5e-9) loopLength 4 with pedal lift at 4 - 0.6e-9.
        // Repeat 0 drops the lift both pre-flatten and post-flatten (>= loopEnd - tol), and Repeat 1 emits the
        // closing lift at 8 - 1.5e-9 on both paths -> lossless, must succeed.
        midiStore.set({ notesByClipId: { 'clip-src': [] }, ccByClipId: {}, pitchBendByClipId: {} });
        const nearLoopEndLiftSource = {
            sourceClipId: 'clip-src',
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readEndBeat: 4 - 1.5e-9,
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-lift', controller: 64, value: 0, beat: 4 - 0.6e-9, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
        };
        const nearLoopEndFragment = {
            startBeat: 0,
            endBeat: 8 - 1.5e-9,
            loopEnabled: true,
            loopLength: 4,
        };
        const nearLoopEndPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['clip-src'],
            copies: [
                {
                    sourceClipId: 'clip-src',
                    targetClipId: 'frag-near-loop-end-lift',
                    frozenSource: nearLoopEndLiftSource,
                    fragmentStartBeat: nearLoopEndFragment.startBeat,
                    fragmentEndBeat: nearLoopEndFragment.endBeat,
                    loopEnabled: nearLoopEndFragment.loopEnabled,
                    loopLength: nearLoopEndFragment.loopLength,
                },
            ],
        });
        expect(nearLoopEndPlan).not.toBeNull();
        const nearLoopEndPreRepeat0 = projectFrozenMidiTakeWindow({
            source: nearLoopEndLiftSource,
            fragment: nearLoopEndFragment,
            absoluteOccurrenceIndex: 0,
            fromBeat: nearLoopEndFragment.startBeat,
            toBeat: nearLoopEndFragment.endBeat,
        })!;
        const nearLoopEndPreRepeat1 = projectFrozenMidiTakeWindow({
            source: nearLoopEndLiftSource,
            fragment: nearLoopEndFragment,
            absoluteOccurrenceIndex: 1,
            fromBeat: nearLoopEndFragment.startBeat,
            toBeat: nearLoopEndFragment.endBeat,
        })!;
        expect(nearLoopEndPreRepeat0.controlChanges).toEqual([]);
        expect(nearLoopEndPreRepeat0.closingControlChanges).toEqual([]);
        expect(nearLoopEndPreRepeat1.controlChanges).toEqual([]);
        expect(nearLoopEndPreRepeat1.closingControlChanges).toMatchObject([
            { controller: 64, value: 0, beat: 8 - 1.5e-9, channel: 0 },
        ]);
        const nearLoopEndCcs = nearLoopEndPlan!.next.clips.find((c) => c.clipId === 'frag-near-loop-end-lift')!.data
            .controlChanges.value;
        expect(
            projectClipControllerEvents({
                controlChanges: nearLoopEndCcs,
                clip: { ...nearLoopEndFragment, midiOffsetBeats: 0 },
                fromBeat: nearLoopEndFragment.startBeat,
                toBeat: nearLoopEndFragment.endBeat,
            }).map(({ controller, value, beat, closesClip }) => ({ controller, value, beat, closesClip }))
        ).toEqual([{ controller: 64, value: 0, beat: 8 - 1.5e-9, closesClip: true }]);

        // 2. Finding 2: readStartBeat = 2 on [0, 6 + 0.5e-9) loopLength 4 with pedal lift at 2 + 0.5e-9.
        // Repeat 0 emits the CC at 2 + 0.5e-9 both pre- and post-flatten and Repeat 1 emits the closing lift at
        // 6 + 0.5e-9 both pre- and post-flatten -> lossless, must succeed.
        const closingOnlyPartialSource = {
            sourceClipId: 'clip-src',
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 2,
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-closing-only', controller: 64, value: 0, beat: 2 + 0.5e-9, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
        };
        const closingOnlyPartialFragment = {
            startBeat: 0,
            endBeat: 6 + 0.5e-9,
            loopEnabled: true,
            loopLength: 4,
        };
        const closingOnlyPartialPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['clip-src'],
            copies: [
                {
                    sourceClipId: 'clip-src',
                    targetClipId: 'frag-closing-only-partial',
                    frozenSource: closingOnlyPartialSource,
                    fragmentStartBeat: closingOnlyPartialFragment.startBeat,
                    fragmentEndBeat: closingOnlyPartialFragment.endBeat,
                    loopEnabled: closingOnlyPartialFragment.loopEnabled,
                    loopLength: closingOnlyPartialFragment.loopLength,
                },
            ],
        });
        expect(closingOnlyPartialPlan).not.toBeNull();
        const closingOnlyPreRepeat0 = projectFrozenMidiTakeWindow({
            source: closingOnlyPartialSource,
            fragment: closingOnlyPartialFragment,
            absoluteOccurrenceIndex: 0,
            fromBeat: closingOnlyPartialFragment.startBeat,
            toBeat: closingOnlyPartialFragment.endBeat,
        })!;
        const closingOnlyPreRepeat1 = projectFrozenMidiTakeWindow({
            source: closingOnlyPartialSource,
            fragment: closingOnlyPartialFragment,
            absoluteOccurrenceIndex: 1,
            fromBeat: closingOnlyPartialFragment.startBeat,
            toBeat: closingOnlyPartialFragment.endBeat,
        })!;
        expect(closingOnlyPreRepeat0.controlChanges).toMatchObject([
            { controller: 64, value: 0, beat: 2 + 0.5e-9, channel: 0 },
        ]);
        expect(closingOnlyPreRepeat0.closingControlChanges).toEqual([]);
        expect(closingOnlyPreRepeat1.controlChanges).toEqual([]);
        expect(closingOnlyPreRepeat1.closingControlChanges).toMatchObject([
            { controller: 64, value: 0, beat: 6 + 0.5e-9, channel: 0 },
        ]);
        const closingOnlyPartialCcs = closingOnlyPartialPlan!.next.clips.find(
            (c) => c.clipId === 'frag-closing-only-partial'
        )!.data.controlChanges.value;
        expect(
            projectClipControllerEvents({
                controlChanges: closingOnlyPartialCcs,
                clip: { ...closingOnlyPartialFragment, midiOffsetBeats: 0 },
                fromBeat: closingOnlyPartialFragment.startBeat,
                toBeat: closingOnlyPartialFragment.endBeat,
            }).map(({ controller, value, beat, closesClip }) => ({ controller, value, beat, closesClip }))
        ).toEqual([
            { controller: 64, value: 0, beat: 2 + 0.5e-9, closesClip: false },
            { controller: 64, value: 0, beat: 6 + 0.5e-9, closesClip: true },
        ]);
    });

    it('losslessly flattens [0.05, 0.65) and [0.05, 1.25) 0.3-beat loops without phantom at-loop-end slivers', () => {
        midiStore.set({ notesByClipId: { 'clip-src': [] }, ccByClipId: {}, pitchBendByClipId: {} });
        const decimalSource = {
            sourceClipId: 'clip-src',
            sourceEntryBeat: 0.05,
            sourceEndBeat: 0.35,
            phaseHeadBeat: 0.05,
            passLengthBeats: 0.3,
            rows: {
                notes: {
                    present: true,
                    value: [
                        { id: 'inside', pitch: 60, startBeat: 0.1, duration: 0.15, velocity: 100 },
                        { id: 'at-loop-end', pitch: 64, startBeat: 0.35, duration: 0.2, velocity: 100 },
                    ],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
        };

        for (const [endBeat, occurrences, expectedStartBeats] of [
            [0.65, [0, 1], [0.1, 0.4]],
            [1.25, [0, 1, 2, 3], [0.1, 0.4, 0.7, 1.0]],
        ] as const) {
            const fragment = {
                startBeat: 0.05,
                endBeat,
                loopEnabled: true,
                loopLength: 0.3,
            };
            const preStarts = occurrences.flatMap((occurrence) =>
                projectFrozenMidiTakeWindow({
                    source: decimalSource,
                    fragment,
                    absoluteOccurrenceIndex: occurrence,
                    fromBeat: fragment.startBeat,
                    toBeat: fragment.endBeat,
                })!.notes.map((n) => Number(n.startBeat.toFixed(12)))
            );
            expect(preStarts).toEqual([...expectedStartBeats]);

            const plan = prepareMidiClipFanOutState({
                sourceClipIds: ['clip-src'],
                copies: [
                    {
                        sourceClipId: 'clip-src',
                        targetClipId: `frag-${endBeat}`,
                        frozenSource: decimalSource,
                        fragmentStartBeat: 0.05,
                        fragmentEndBeat: endBeat,
                        loopEnabled: true,
                        loopLength: 0.3,
                    },
                ],
            });
            expect(plan).not.toBeNull();
            const flattenedNotes = plan!.next.clips.find((c) => c.clipId === `frag-${endBeat}`)!.data.notes.value;
            const postFlatten = projectMidiClipPlayback({
                notes: flattenedNotes,
                controlChanges: [],
                clip: {
                    id: `frag-${endBeat}`,
                    startBeat: 0.05,
                    endBeat,
                    midiOffsetBeats: 0.05,
                    loopEnabled: true,
                    loopLength: 0.3,
                },
            });
            expect(postFlatten.notes.map((n) => Number(n.startBeat.toFixed(12)))).toEqual([...expectedStartBeats]);
        }
    });
});
