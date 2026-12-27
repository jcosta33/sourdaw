import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { valuesEqual } from '#/utils/structuralEquality';

import { EMPTY_STATE, note } from '../../../__tests__/prepareMidiClipFanOutStateFixtures';
import { midiStore } from '../../../stores/midiStore';
import { materializeFrozenMidiTakeRows } from '../materializeFrozenMidiTakeRows';
import { prepareMidiClipFanOutState } from '../prepareMidiClipFanOutState';
import { projectChannelBend } from '../projectChannelBend';
import { projectClipControllerEvents } from '../projectClipControllerEvents';
import { projectMidiClipPlayback } from '../projectMidiClipPlayback';
import { restoreMidiClipGlueState } from '../restoreMidiClipGlueState';
import { verifyFrozenControllerAndBendParity } from '../verifyFrozenControllerAndBendParity';

describe('prepareMidiClipFanOutState', () => {
    beforeEach(() => {
        midiStore.set(EMPTY_STATE);
    });

    afterEach(() => {
        midiStore.set(EMPTY_STATE);
    });

    it('materializes frozenSource rows instead of live store rows and respects read bounds and closing pedal lifts', () => {
        midiStore.set({
            notesByClipId: { 'host-clip': [note('live-note', 0, 48)] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const start = structuredClone(midiStore.value!);

        const frozenSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [
                        { ...note('f-p0', 4.5, 60), recordingPassIndex: 0 },
                        {
                            ...note('f-p1-cross', 3, 67),
                            duration: 3,
                            recordingPassIndex: 1,
                            expression: {
                                pressure: [
                                    { offsetBeats: 0.5, value: 40 },
                                    { offsetBeats: 1.5, value: 90 },
                                ],
                            },
                        },
                        // Zero-duration notes: before readStart (dropped), inside [4, 7) (kept), at readEnd (dropped).
                        { ...note('f-p1-zero-before', 3.5, 62), duration: 0, recordingPassIndex: 1 },
                        { ...note('f-p1-zero-in', 5.5, 65), duration: 0, recordingPassIndex: 1 },
                        { ...note('f-p1-zero-end', 7, 69), duration: 0, recordingPassIndex: 1 },
                        { ...note('f-p1-after', 7.5, 72), recordingPassIndex: 1 },
                    ],
                },
                controlChanges: {
                    present: true,
                    value: [
                        // Two distinct RPN writes before readStartBeat (4): RPN 0:0 = ±12 at beat 1,
                        // followed by Null RPN (101=127, 100=127) at beat 2. Naive last-value CC
                        // carry would collapse to 101=127, 100=127, 6=12 and lose the RPN 0:0 range.
                        { id: 'cc-rpn-msb', controller: 101, value: 0, beat: 1, channel: 0 },
                        { id: 'cc-rpn-lsb', controller: 100, value: 0, beat: 1, channel: 0 },
                        { id: 'cc-data-msb', controller: 6, value: 12, beat: 1, channel: 0 },
                        { id: 'cc-null-msb', controller: 101, value: 127, beat: 2, channel: 0 },
                        { id: 'cc-null-lsb', controller: 100, value: 127, beat: 2, channel: 0 },
                        { id: 'cc-mod-carry', controller: 1, value: 64, beat: 2, channel: 0 },
                        { id: 'cc-closing-lift', controller: 64, value: 0, beat: 7, channel: 0 },
                        { id: 'cc-after', controller: 1, value: 127, beat: 7.5, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [
                        { id: 'pb-carry', value: 2048, beat: 2, channel: 0 },
                        { id: 'pb-inside', value: 4096, beat: 5, channel: 0 },
                        { id: 'pb-at-end', value: 1024, beat: 7, channel: 0 },
                    ],
                },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
            readStartBeat: 4,
            readEndBeat: 7,
        };

        // Fragment [3, 7) starts before readStartBeat (4) and ends right at readEndBeat (7):
        // carries before 4 are projected onto beat 4, crossing note is trimmed with expression sliced,
        // and the pedal lift on 7 survives as the closing line.
        const plan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-frozen',
                    recordingPassIndex: 1,
                    frozenSource,
                    fragmentStartBeat: 3,
                    fragmentEndBeat: 7,
                },
            ],
        });

        expect(plan).not.toBeNull();
        const frozenData = plan!.next.clips[1]!.data;
        expect(frozenData.notes.value).toMatchObject([
            {
                pitch: 67,
                startBeat: 4,
                duration: 2,
                pressure: 40,
                expression: { pressure: [{ offsetBeats: 0.5, value: 90 }] },
            },
            {
                pitch: 65,
                startBeat: 5.5,
                duration: 0,
            },
        ]);
        expect(frozenData.notes.value[0]!.id).not.toBe('f-p1-cross');
        // No raw CC before readStartBeat (4) leaks; reconciled RPN sequence declares RPN 0:0 = ±12
        // THEN selects Null RPN at beat 4, ahead of carried mod wheel and closing pedal lift at 7.
        expect(
            frozenData.controlChanges.value.map(({ controller, value, beat }) => ({ controller, value, beat }))
        ).toEqual([
            { controller: 101, value: 0, beat: 4 },
            { controller: 100, value: 0, beat: 4 },
            { controller: 6, value: 12, beat: 4 },
            { controller: 38, value: 0, beat: 4 },
            { controller: 101, value: 127, beat: 4 },
            { controller: 100, value: 127, beat: 4 },
            { controller: 1, value: 64, beat: 4 },
            { controller: 64, value: 0, beat: 7 },
        ]);
        expect(frozenData.pitchBends.value).toMatchObject([
            { value: 2048, beat: 4 },
            { value: 4096, beat: 5 },
        ]);
        // Carried bend still evaluates at ±12 semitones through projectChannelBend.
        const bends = projectChannelBend({
            clips: [
                {
                    clip: { startBeat: 3, endBeat: 7, midiOffsetBeats: 3 },
                    controlChanges: frozenData.controlChanges.value,
                    pitchBends: frozenData.pitchBends.value,
                },
            ],
            frameAtBeat: (beat) => Math.round(beat * 48_000),
        });
        expect(bends.map(({ beat, value, rangeSemitones }) => ({ beat, value, rangeSemitones }))).toEqual([
            { beat: 4, value: 2048, rangeSemitones: 12 },
            { beat: 5, value: 4096, rangeSemitones: 12 },
        ]);

        expect(restoreMidiClipGlueState({ expected: plan!.previous, replacement: plan!.next })).toBe(true);
        expect(restoreMidiClipGlueState({ expected: plan!.next, replacement: plan!.previous })).toBe(true);
        expect(valuesEqual(midiStore.value!, start)).toBe(true);
    });

    it('reconciles multi-message pre-head RPN/NRPN state on ordinary unbounded frozen takes', () => {
        midiStore.set(EMPTY_STATE);
        const unboundedSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: { present: true, value: [note('n-in', 5, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        // Beat 1 sets RPN 0:0 = ±12; Beat 2 sets RPN 0:1 = 64 (fine tuning).
                        // Naive lane carry on an ordinary flattened clip would drop RPN 0:0 entirely.
                        { id: 'rpn0-msb', controller: 101, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn0-lsb', controller: 100, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn0-data', controller: 6, value: 12, beat: 1, channel: 0 },
                        { id: 'rpn1-msb', controller: 101, value: 0, beat: 2, channel: 0 },
                        { id: 'rpn1-lsb', controller: 100, value: 1, beat: 2, channel: 0 },
                        { id: 'rpn1-data', controller: 6, value: 64, beat: 2, channel: 0 },
                        { id: 'cc-closing', controller: 64, value: 0, beat: 8, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-in', value: 4096, beat: 5, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };

        const plan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-unbounded',
                    frozenSource: unboundedSource,
                    fragmentStartBeat: 4,
                    fragmentEndBeat: 8,
                },
            ],
        });

        expect(plan).not.toBeNull();
        const data = plan!.next.clips[1]!.data;
        expect(data.controlChanges.value.map(({ controller, value, beat }) => ({ controller, value, beat }))).toEqual([
            { controller: 101, value: 0, beat: 4 },
            { controller: 100, value: 0, beat: 4 },
            { controller: 6, value: 12, beat: 4 },
            { controller: 38, value: 0, beat: 4 },
            { controller: 101, value: 0, beat: 4 },
            { controller: 100, value: 1, beat: 4 },
            { controller: 6, value: 64, beat: 4 },
            { controller: 38, value: 0, beat: 4 },
            { controller: 64, value: 0, beat: 8 },
        ]);

        // Playback of the flattened ordinary clip replays the full RPN sequence + closing lift + ±12 bend range.
        const playedCcs = projectClipControllerEvents({
            controlChanges: data.controlChanges.value,
            clip: { startBeat: 4, endBeat: 8, midiOffsetBeats: 4 },
            fromBeat: 0,
            toBeat: 10,
        });
        expect(
            playedCcs.map(({ controller, value, beat, closesClip }) => ({ controller, value, beat, closesClip }))
        ).toEqual([
            { controller: 101, value: 0, beat: 4, closesClip: false },
            { controller: 100, value: 0, beat: 4, closesClip: false },
            { controller: 6, value: 12, beat: 4, closesClip: false },
            { controller: 38, value: 0, beat: 4, closesClip: false },
            { controller: 101, value: 0, beat: 4, closesClip: false },
            { controller: 100, value: 1, beat: 4, closesClip: false },
            { controller: 6, value: 64, beat: 4, closesClip: false },
            { controller: 38, value: 0, beat: 4, closesClip: false },
            { controller: 64, value: 0, beat: 8, closesClip: true },
        ]);
        const playedBends = projectChannelBend({
            clips: [
                {
                    clip: { startBeat: 4, endBeat: 8, midiOffsetBeats: 4 },
                    controlChanges: data.controlChanges.value,
                    pitchBends: data.pitchBends.value,
                },
            ],
            frameAtBeat: (beat) => Math.round(beat * 48_000),
        });
        expect(playedBends).toMatchObject([{ beat: 5, value: 4096, rangeSemitones: 12 }]);
    });

    it('returns empty controllers and pitch bends without fabricating a closing lift when the read window is empty', () => {
        midiStore.set(EMPTY_STATE);
        const source = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: { present: true, value: [note('n-1', 5, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-before', controller: 1, value: 90, beat: 1, channel: 0 },
                        { id: 'cc-lift-before', controller: 64, value: 0, beat: 2, channel: 0 },
                        { id: 'cc-at-readstart', controller: 64, value: 0, beat: 4, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-before', value: 2048, beat: 1.5, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 4,
            readEndBeat: 7,
        };

        // Fragment [0, 3) lies wholly before readStartBeat (4) -> empty source window.
        const beforePlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-empty-before',
                    frozenSource: source,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 3,
                },
            ],
        });
        expect(beforePlan).not.toBeNull();
        expect(beforePlan!.next.clips[1]!.data.controlChanges.value).toEqual([]);
        expect(beforePlan!.next.clips[1]!.data.pitchBends.value).toEqual([]);

        // Fragment [7, 10) starts at readEndBeat (7) -> empty source window.
        const afterPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-empty-after',
                    frozenSource: source,
                    fragmentStartBeat: 7,
                    fragmentEndBeat: 10,
                },
            ],
        });
        expect(afterPlan).not.toBeNull();
        expect(afterPlan!.next.clips[1]!.data.controlChanges.value).toEqual([]);
        expect(afterPlan!.next.clips[1]!.data.pitchBends.value).toEqual([]);

        // Looped fragment [0, 8) with loopLength 4 only reads [0, 4) per repeat, so readStartBeat: 5..7
        // never intersects any repeat window (must use strideBeats 4, not total fragment span 8).
        const loopedEmptySource = {
            ...source,
            readStartBeat: 5,
            readEndBeat: 7,
        };
        const loopedEmptyPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-empty-looped',
                    frozenSource: loopedEmptySource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 8,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(loopedEmptyPlan).not.toBeNull();
        expect(loopedEmptyPlan!.next.clips[1]!.data.controlChanges.value).toEqual([]);
        expect(loopedEmptyPlan!.next.clips[1]!.data.pitchBends.value).toEqual([]);
    });

    it('projects pre-readStartBeat carries onto readStartBeat even when no pre-head RPNs exist', () => {
        midiStore.set(EMPTY_STATE);
        const noRpnOverhangSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: { present: true, value: [note('n-in', 5, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-mod-before', controller: 1, value: 64, beat: 2, channel: 0 },
                        { id: 'cc-ped-before', controller: 64, value: 127, beat: 2.5, channel: 0 },
                        { id: 'cc-in', controller: 1, value: 96, beat: 5, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-before', value: 2048, beat: 2, channel: 0 }],
                },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
            readStartBeat: 4,
            readEndBeat: 7,
        };

        // Fragment [3, 7) starts before readStartBeat (4) with ZERO RPN rows:
        // raw rows at beat 2 / 2.5 must not leak before beat 4; carries project onto beat 4.
        const plan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-overhang-no-rpn',
                    frozenSource: noRpnOverhangSource,
                    fragmentStartBeat: 3,
                    fragmentEndBeat: 7,
                },
            ],
        });
        expect(plan).not.toBeNull();
        const data = plan!.next.clips[1]!.data;
        expect(data.controlChanges.value.map(({ controller, value, beat }) => ({ controller, value, beat }))).toEqual([
            { controller: 1, value: 64, beat: 4 },
            { controller: 64, value: 127, beat: 4 },
            { controller: 1, value: 96, beat: 5 },
        ]);
        expect(data.pitchBends.value.map(({ value, beat }) => ({ value, beat }))).toEqual([{ value: 2048, beat: 4 }]);
    });

    it('preserves loop-end-aligned readEndBeat closing pedal lifts and refuses mid-loop readEndBeat closing lifts', () => {
        midiStore.set(EMPTY_STATE);
        const loopEndAlignedSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: { present: true, value: [note('n-1', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 0.5, channel: 0 },
                        // Non-lift CCs right on readEndBeat (4) must be dropped; only the pedal lift survives.
                        { id: 'cc-mod-end', controller: 1, value: 100, beat: 4, channel: 0 },
                        { id: 'cc-press-end', controller: 64, value: 127, beat: 4, channel: 0 },
                        { id: 'cc-lift-end', controller: 64, value: 0, beat: 4, channel: 0 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readEndBeat: 4,
        };

        // Loop [0, 8) with loopLength 4: Repeat 0 [0, 4) suppresses beat-4 lift on inner seam,
        // Repeat 1 [4, 8) emits it on closing line beat 8.
        const alignedPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-loop-aligned',
                    frozenSource: loopEndAlignedSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 8,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(alignedPlan).not.toBeNull();
        const alignedCcs = alignedPlan!.next.clips[1]!.data.controlChanges.value;
        expect(alignedCcs).toMatchObject([
            { controller: 64, value: 127, beat: 0.5 },
            { controller: 64, value: 0, beat: 4 },
        ]);
        const playedAlignedCcs = projectClipControllerEvents({
            controlChanges: alignedCcs,
            clip: { startBeat: 0, endBeat: 8, loopEnabled: true, loopLength: 4 },
            fromBeat: 0,
            toBeat: 10,
        });
        expect(playedAlignedCcs.map(({ value, beat, closesClip }) => ({ value, beat, closesClip }))).toEqual([
            { value: 127, beat: 0.5, closesClip: false },
            { value: 127, beat: 4.5, closesClip: false },
            { value: 0, beat: 8, closesClip: true },
        ]);

        // Mid-loop readEndBeat (3 < loopLength 4) closing Repeat 1 of [0, 7): Repeat 0 suppresses
        // beat-3 lift while Repeat 1 emits it at beat 7 — unrepresentable on one looped clip.
        const midLoopLiftSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: { present: true, value: [note('n-1', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-press', controller: 64, value: 127, beat: 0.5, channel: 0 },
                        { id: 'cc-lift-mid', controller: 64, value: 0, beat: 3, channel: 0 },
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
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-loop-mid',
                        frozenSource: midLoopLiftSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 7,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();
    });

    it('refuses when collapsing a carried pitch bend onto headBeat would change its RPN 0 bend range', () => {
        midiStore.set(EMPTY_STATE);

        // Case 1: bend recorded under ±12 at beat 2, then RPN 0 changed to ±2 at beat 3 before headBeat 4.
        const twelveToTwoSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: { present: true, value: [note('n-1', 5, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-12-msb', controller: 101, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-12-lsb', controller: 100, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-12-data', controller: 6, value: 12, beat: 1, channel: 0 },
                        { id: 'rpn-2-msb', controller: 101, value: 0, beat: 3, channel: 0 },
                        { id: 'rpn-2-lsb', controller: 100, value: 0, beat: 3, channel: 0 },
                        { id: 'rpn-2-data', controller: 6, value: 2, beat: 3, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-12', value: 4096, beat: 2, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-12-to-2',
                        frozenSource: twelveToTwoSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).toBeNull();

        // Case 2: bend recorded under default ±2 at beat 1, then RPN 0 changed to ±12 at beat 2 before readStartBeat 4.
        const defaultToTwelveSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: { present: true, value: [note('n-1', 5, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-12-msb', controller: 101, value: 0, beat: 2, channel: 0 },
                        { id: 'rpn-12-lsb', controller: 100, value: 0, beat: 2, channel: 0 },
                        { id: 'rpn-12-data', controller: 6, value: 12, beat: 2, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-default', value: 4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
            readStartBeat: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-2-to-12',
                        frozenSource: defaultToTwelveSource,
                        fragmentStartBeat: 3,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).toBeNull();
    });

    it('allows mid-loop readEndBeat looped fragments when only non-lift CCs sit on readEndBeat and drops those CCs', () => {
        midiStore.set(EMPTY_STATE);
        const midLoopNonLiftSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: { present: true, value: [note('n-1', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'cc-inside', controller: 1, value: 40, beat: 1, channel: 0 },
                        // Non-lift CCs on readEndBeat (3) are NOT closing pedal lifts: must not refuse, must be dropped.
                        { id: 'cc-mod-end', controller: 1, value: 100, beat: 3, channel: 0 },
                        { id: 'cc-press-end', controller: 64, value: 127, beat: 3, channel: 0 },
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

        const plan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-mid-nonlift',
                    frozenSource: midLoopNonLiftSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 7,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(plan).not.toBeNull();
        expect(plan!.next.clips[1]!.data.controlChanges.value).toMatchObject([{ controller: 1, value: 40, beat: 1 }]);
    });

    it('caps looped frozen take notes to loopLength before clipping to readStartBeat so no phantom wrapped tails appear', () => {
        midiStore.set(EMPTY_STATE);
        const longLoopedNoteSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [
                        {
                            ...note('n-long', 0, 60),
                            duration: 6,
                            expression: {
                                pressure: [
                                    { offsetBeats: 1, value: 50 },
                                    { offsetBeats: 5, value: 110 },
                                ],
                            },
                        },
                    ],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 3,
        };

        // [0, 8) looped at loopLength 4 with readStartBeat 3 and note [0, 6):
        // pre-flatten caps note to [0, 4) then clips to [3, 4), playing [3, 4) and [7, 8) only.
        const plan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-loop-capped',
                    frozenSource: longLoopedNoteSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 8,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(plan).not.toBeNull();
        const storedNotes = plan!.next.clips[1]!.data.notes.value;
        expect(storedNotes).toMatchObject([{ pitch: 60, startBeat: 3, duration: 1, pressure: 50 }]);
        expect(storedNotes[0]!.expression).toBeUndefined();

        const played = projectMidiClipPlayback({
            notes: storedNotes,
            controlChanges: [],
            clip: { id: 'frag-loop-capped', startBeat: 0, endBeat: 8, loopEnabled: true, loopLength: 4 },
        });
        expect(played.notes.map(({ pitch, startBeat, duration }) => ({ pitch, startBeat, duration }))).toEqual([
            { pitch: 60, startBeat: 3, duration: 1 },
            { pitch: 60, startBeat: 7, duration: 1 },
        ]);
    });

    it('refuses looped frozen takes when readStartBeat pushes an audible wrapped note tail past loopLength', () => {
        midiStore.set(EMPTY_STATE);
        const droppedWrappedTailSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-cross', 3, 60), duration: 3 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 5,
            readEndBeat: 7,
        };

        // Pre-flatten wrapped window plays [5, 6) at [1, 2) and [5, 6); storing startBeat: 5
        // on a loopLength: 4 clip would be dropped by isBeatInClipLoopWindow into silence.
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-dropped-wrap',
                        frozenSource: droppedWrappedTailSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();
    });

    it('does not loop-cap notes on non-looped bounded frozen takes and respects single-repeat partial-loop empty bounds', () => {
        midiStore.set(EMPTY_STATE);

        // Non-looped fragment [4, 6) (length 2) with readStartBeat: 4 and note [0, 5):
        // must NOT cap duration to 2 (which would drop [0, 2) before readStartBeat 4); keeps [4, 5).
        const nonLoopedLongNoteSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: { present: true, value: [{ ...note('n-long', 0, 60), duration: 5 }] },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 6,
            phaseHeadBeat: 4,
            passLengthBeats: 2,
            readStartBeat: 4,
        };
        const nonLoopedPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-non-looped-long',
                    frozenSource: nonLoopedLongNoteSource,
                    fragmentStartBeat: 4,
                    fragmentEndBeat: 6,
                    loopEnabled: false,
                },
            ],
        });
        expect(nonLoopedPlan).not.toBeNull();
        expect(nonLoopedPlan!.next.clips[1]!.data.notes.value).toMatchObject([
            { pitch: 60, startBeat: 4, duration: 1 },
        ]);

        // Single-repeat partial-loop [0, 2) with loopLength: 4 and readStartBeat: 3..4:
        // repeatSpanBeats is 2 (not 4), so [0, 2) does not intersect [3, 4) -> empty controllers/bends.
        const partialLoopEmptySource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: { present: true, value: [note('n-in', 3.5, 60)] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-before', controller: 1, value: 80, beat: 1, channel: 0 }],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-before', value: 1024, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 3,
            readEndBeat: 4,
        };
        const partialEmptyPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-partial-empty',
                    frozenSource: partialLoopEmptySource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 2,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(partialEmptyPlan).not.toBeNull();
        expect(partialEmptyPlan!.next.clips[1]!.data.controlChanges.value).toEqual([]);
        expect(partialEmptyPlan!.next.clips[1]!.data.pitchBends.value).toEqual([]);
    });

    it('refuses wrapped tails within float tolerance of loopEndSourceBeat when readStartBeat pushes them past loopEnd', () => {
        midiStore.set(EMPTY_STATE);
        // 0.3 + 0.3 + 0.3 === 0.8999999999999999 < 0.9, so pre-flatten wraps [0.9, 1.4) onto [0, 0.5).
        // Clipped to readStartBeat: 0.9, the stored note starts at 0.9 >= loopLength (0.9) and would drop to silence.
        const ulpWrappedTailSource = {
            sourceClipId: 'orig-ulp-tail',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-ulp-tail', 0.3 + 0.3 + 0.3, 60), duration: 0.5 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 0.9,
            phaseHeadBeat: 0,
            passLengthBeats: 0.9,
            readStartBeat: 0.9,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-ulp-tail',
                        frozenSource: ulpWrappedTailSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 1.8,
                        loopEnabled: true,
                        loopLength: 0.9,
                    },
                ],
            })
        ).toBeNull();
    });

    it('preserves zero-duration readStart notes, allows notes at exact loopEnd, guards spanless readStart>=readEnd, exact-tolerance windows, postBends-only pass expansion, and non-dyadic bend offset parity', () => {
        // 1. `clipNoteToReadBounds` (`note.startBeat >= readStart && note.startBeat < readEnd`):
        // A zero-duration note starting at exact `startBeat === readStart` must be preserved.
        const zeroDurationAtHeadSource = {
            sourceClipId: 'orig-zero-dur-head',
            rows: {
                notes: {
                    present: true,
                    value: [{ id: 'n-zero-at-read-start', pitch: 60, startBeat: 4, duration: 0, velocity: 100 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 4,
            readEndBeat: 7,
        };
        midiStore.set({
            notesByClipId: { 'host-clip': [] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const zeroDurPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-zero-dur-head',
                    frozenSource: zeroDurationAtHeadSource,
                    fragmentStartBeat: 4,
                    fragmentEndBeat: 7,
                },
            ],
        });
        expect(zeroDurPlan).not.toBeNull();
        expect(zeroDurPlan!.next.clips[1]!.data.notes.value).toHaveLength(1);
        expect(zeroDurPlan!.next.clips[1]!.data.notes.value[0]!.startBeat).toBe(4);
        expect(zeroDurPlan!.next.clips[1]!.data.notes.value[0]!.duration).toBe(0);

        // 2. `hasDroppedWrappedTail` (`capped.startBeat < loopEndSourceBeat`):
        // A note starting at exact `startBeat === loopEndSourceBeat` on a bounded looped take is outside
        // the first loop iteration rather than a wrapped tail and must not trigger refusal.
        const exactLoopEndNoteSource = {
            sourceClipId: 'orig-exact-loop-end-note',
            rows: {
                notes: {
                    present: true,
                    value: [note('n-at-loop-end', 4, 60)],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 0,
            readEndBeat: 6,
        };
        const exactLoopEndPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-exact-loop-end-note',
                    frozenSource: exactLoopEndNoteSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 8,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(exactLoopEndPlan).not.toBeNull();

        // 3. `hasSubToleranceEmittedControls` (`Math.max(fragmentStartInSource, readStartBeat ?? -Infinity) >= readEnd`):
        // A spanless source with `sourceEntryBeat < readEndBeat` and `readStartBeat >= readEndBeat` has an empty
        // window and must materialize cleanly with empty controls despite an earlier CC/bend before `readEndBeat`.
        const emptyReadStartSpanlessResult = materializeFrozenMidiTakeRows({
            source: {
                sourceClipId: 'orig-spanless-readstart-ge-end',
                rows: {
                    notes: { present: false, value: [] },
                    controlChanges: {
                        present: true,
                        value: [{ id: 'cc-before-end', controller: 64, value: 127, beat: 1, channel: 0 }],
                    },
                    pitchBends: {
                        present: true,
                        value: [{ id: 'pb-before-end', value: 2048, beat: 1, channel: 0 }],
                    },
                },
                sourceEntryBeat: 0,
                sourceEndBeat: 4,
                phaseHeadBeat: 0,
                passLengthBeats: 4,
                readStartBeat: 2,
                readEndBeat: 2,
            },
        });
        expect(emptyReadStartSpanlessResult).not.toBeNull();
        expect(emptyReadStartSpanlessResult!.controlChanges).toEqual([]);
        expect(emptyReadStartSpanlessResult!.pitchBends).toEqual([]);

        // 4. `materializeFrozenControlAndBendRows` (`headBeat >= maxWindowEnd - SAME_BEAT_TOLERANCE`):
        // An exact `SAME_BEAT_TOLERANCE`-wide spanless window (`[4 - 1e-9, 4)`) carrying an earlier CC
        // must hit the sub-tolerance refusal branch rather than silently flattening to empty controls.
        const exactToleranceWindowSource = {
            sourceClipId: 'orig-exact-tol-window',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-exact-tol', controller: 64, value: 127, beat: 1, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 4 - 1e-9,
            readEndBeat: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-exact-tol-window',
                        frozenSource: exactToleranceWindowSource,
                    },
                ],
            })
        ).toBeNull();

        // 5. `findLatestOverlappingExternalBendBeat` (`for (const bend of [...preBends, ...postBends])`):
        // Copy 0 (frozen [0.2, 1.7), loopLength 0.3, sourceEntryBeat 0, phaseHeadBeat 0.1, bend at 0.3999999989999999)
        // emits preBends on repeats 0..3 (stopping at ~1.4, before Copy 1's startBeat = 1.45), while its non-dyadic
        // repeat 4 emits a postBend at ~1.7. Copy 1 (non-frozen [1.45, 2.0), loopLength 0.1) flips bend ownership
        // only on Pass 3 (`startBeat = 1.75`, `ownBendBeat = 1.67`), so scanning `postBends` is required to extend
        // checked passes past Pass 1 (`1.65`) onto Pass 3 (`1.75`).
        const postBendsLaterFrozenSource = {
            sourceClipId: 'orig-post-bends-later',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-r4-post-only', value: -4096, beat: 0.3999999989999999, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 1,
            phaseHeadBeat: 0.1,
            passLengthBeats: 1,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-short-loop', 0.02, 60), duration: 0.1, pitchBend: 2000, channel: 0 }],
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
                        targetClipId: 'frag-post-later-0',
                        frozenSource: postBendsLaterFrozenSource,
                        fragmentStartBeat: 0.2,
                        fragmentEndBeat: 1.7,
                        loopEnabled: true,
                        loopLength: 0.3,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-post-later-1',
                        fragmentStartBeat: 1.45,
                        fragmentEndBeat: 2,
                        midiOffsetBeats: 0,
                        loopEnabled: true,
                        loopLength: 0.1,
                    },
                ],
            })
        ).toBeNull();

        // 6. `projectCopyPitchBends` (`frozenMidiTakeSourceBeat(copy.frozenSource, copy.fragmentStartBeat)`):
        // With `sourceEntryBeat: 0.1, phaseHeadBeat: 0.2, fragmentStartBeat: 4 / 3, fragmentEndBeat: 4 / 3 + 0.5`,
        // `beat = 1.733333332333333` equals both pre-flatten and post-flatten `visibleEndBeat - SAME_BEAT_TOLERANCE`,
        // so Copy 0 emits no bend in either pass. Reversing subtraction order shifts `midiOffsetBeats` by +1 ULP,
        // causing Copy 0 to emit a phantom post-flatten bend that flips Copy 1's crossing note at `startBeat: 1.9`.
        const nonDyadicOffsetFrozenSource = {
            sourceClipId: 'orig-non-dyadic-offset',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-ulp-cutoff', value: -4096, beat: 1.733333332333333, channel: 0 }],
                },
            },
            sourceEntryBeat: 0.1,
            sourceEndBeat: 4,
            phaseHeadBeat: 0.2,
            passLengthBeats: 4,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-cross-ulp', 1.5, 60), duration: 2, pitchBend: 2000, channel: 0 }],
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
                        targetClipId: 'frag-ulp-0',
                        frozenSource: nonDyadicOffsetFrozenSource,
                        fragmentStartBeat: 4 / 3,
                        fragmentEndBeat: 4 / 3 + 0.5,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-ulp-1',
                        fragmentStartBeat: 1.9,
                        fragmentEndBeat: 4,
                        midiOffsetBeats: 1.9,
                    },
                ],
            })
        ).not.toBeNull();
    });

    it('drops boundary-touching positive-duration notes without zero-duration phantoms', () => {
        // `clipNoteToReadBounds` (`if (clippedEnd <= clippedStart)`):
        // Positive-duration notes touching readStartBeat (end === readStart) or readEndBeat (start === readEnd)
        // must be dropped rather than emitted as phantom zero-duration notes.
        const touchingReadBoundsSource = {
            sourceClipId: 'orig-touching-read-bounds',
            rows: {
                notes: {
                    present: true,
                    value: [
                        { id: 'n-touch-start', pitch: 60, startBeat: 2, duration: 2, velocity: 100 },
                        { id: 'n-touch-end', pitch: 64, startBeat: 7, duration: 1, velocity: 100 },
                    ],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 4,
            readEndBeat: 7,
        };
        midiStore.set({
            notesByClipId: { 'host-clip': [] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const touchingPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-touching-read-bounds',
                    frozenSource: touchingReadBoundsSource,
                    fragmentStartBeat: 4,
                    fragmentEndBeat: 7,
                },
            ],
        });
        expect(touchingPlan).not.toBeNull();
        expect(touchingPlan!.next.clips[1]!.data.notes.value).toEqual([]);
    });

    it('preserves duplicate-lane head CCs, closing sustain lifts, and decimal looping repeats in materializeFrozenMidiTakeRows and parity check', () => {
        const dupHeadSource = {
            sourceClipId: 'orig-dup-head-cc',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'mod-1', controller: 1, value: 20, channel: 0, beat: 0.05 },
                        { id: 'mod-2', controller: 1, value: 80, channel: 0, beat: 0.05 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0.05,
            sourceEndBeat: 1.05,
            phaseHeadBeat: 1,
            passLengthBeats: 1,
        };
        const dupHeadMaterialized = materializeFrozenMidiTakeRows({
            source: dupHeadSource,
            fragmentStartBeat: 1,
            fragmentEndBeat: 2,
        });
        expect(dupHeadMaterialized).not.toBeNull();
        expect(dupHeadMaterialized!.controlChanges.map((row) => [row.id, row.value])).toEqual([
            ['mod-1', 20],
            ['mod-2', 80],
        ]);
        expect(
            verifyFrozenControllerAndBendParity({
                source: dupHeadSource,
                fragmentStartBeat: 1,
                fragmentEndBeat: 2,
                clipOrder: 0,
                fragmentStartInSource: dupHeadMaterialized!.fragmentStartInSource,
                repeats: dupHeadMaterialized!.repeats,
                materializedNotes: dupHeadMaterialized!.notes,
                materializedControlChanges: dupHeadMaterialized!.controlChanges,
                materializedPitchBends: dupHeadMaterialized!.pitchBends,
            })
        ).not.toBeNull();

        const closingLiftSource = {
            sourceClipId: 'orig-closing-lift-drift',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'lift', controller: 64, value: 0, channel: 0, beat: 0.15 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0.05,
            sourceEndBeat: 0.15,
            phaseHeadBeat: 0,
            passLengthBeats: 0.1,
        };
        const closingLiftMaterialized = materializeFrozenMidiTakeRows({
            source: closingLiftSource,
            fragmentStartBeat: 0,
            fragmentEndBeat: 0.1,
        });
        expect(closingLiftMaterialized).not.toBeNull();
        expect(closingLiftMaterialized!.controlChanges.map((row) => [row.id, row.beat])).toEqual([['lift', 0.15]]);
        expect(
            verifyFrozenControllerAndBendParity({
                source: closingLiftSource,
                fragmentStartBeat: 0,
                fragmentEndBeat: 0.1,
                clipOrder: 0,
                fragmentStartInSource: closingLiftMaterialized!.fragmentStartInSource,
                repeats: closingLiftMaterialized!.repeats,
                materializedNotes: closingLiftMaterialized!.notes,
                materializedControlChanges: closingLiftMaterialized!.controlChanges,
                materializedPitchBends: closingLiftMaterialized!.pitchBends,
            })
        ).not.toBeNull();

        const repeat60Source = {
            sourceClipId: 'orig-repeat-06',
            rows: {
                notes: {
                    present: true,
                    value: [{ id: 'main', pitch: 60, startBeat: 0.05, duration: 0.2, velocity: 100 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0.05,
            sourceEndBeat: 0.65,
            phaseHeadBeat: 0.05,
            passLengthBeats: 0.6,
        };
        const repeat60Materialized = materializeFrozenMidiTakeRows({
            source: repeat60Source,
            fragmentStartBeat: 0.05,
            fragmentEndBeat: 1.25,
            loopEnabled: true,
            loopLength: 0.6,
        });
        expect(repeat60Materialized).not.toBeNull();
        expect(repeat60Materialized!.notes.map((row) => [row.id, row.startBeat, row.duration])).toEqual([
            ['main', 0.05, 0.2],
        ]);
        expect(
            verifyFrozenControllerAndBendParity({
                source: repeat60Source,
                fragmentStartBeat: 0.05,
                fragmentEndBeat: 1.25,
                loopEnabled: true,
                loopLength: 0.6,
                clipOrder: 0,
                fragmentStartInSource: repeat60Materialized!.fragmentStartInSource,
                repeats: repeat60Materialized!.repeats,
                materializedNotes: repeat60Materialized!.notes,
                materializedControlChanges: repeat60Materialized!.controlChanges,
                materializedPitchBends: repeat60Materialized!.pitchBends,
            })
        ).not.toBeNull();

        const repeat30Source = {
            sourceClipId: 'orig-repeat-03',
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
            sourceEntryBeat: 0.05,
            sourceEndBeat: 0.35,
            phaseHeadBeat: 0.05,
            passLengthBeats: 0.3,
        };
        const repeat30Materialized = materializeFrozenMidiTakeRows({
            source: repeat30Source,
            fragmentStartBeat: 0.05,
            fragmentEndBeat: 0.95,
            loopEnabled: true,
            loopLength: 0.3,
        });
        expect(repeat30Materialized).not.toBeNull();
        expect(repeat30Materialized!.notes.map((row) => [row.id, row.startBeat, row.duration])).toEqual([
            ['inside', 0.1, 0.15],
            ['at-loop-end', 0.35, 0.2],
        ]);
        expect(
            verifyFrozenControllerAndBendParity({
                source: repeat30Source,
                fragmentStartBeat: 0.05,
                fragmentEndBeat: 0.95,
                loopEnabled: true,
                loopLength: 0.3,
                clipOrder: 0,
                fragmentStartInSource: repeat30Materialized!.fragmentStartInSource,
                repeats: repeat30Materialized!.repeats,
                materializedNotes: repeat30Materialized!.notes,
                materializedControlChanges: repeat30Materialized!.controlChanges,
                materializedPitchBends: repeat30Materialized!.pitchBends,
            })
        ).not.toBeNull();
    });

    it('preserves closing sustain lifts and avoids sub-noise trailing repeats when materializing [0.05, 0.65) and [0.3, 0.9) decimal loops', () => {
        const closingLiftSource = {
            sourceClipId: 'orig-closing-03',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'closing-lift', controller: 64, value: 0, channel: 0, beat: 0.35 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0.05,
            sourceEndBeat: 0.35,
            phaseHeadBeat: 0.05,
            passLengthBeats: 0.3,
        };
        const closingLiftMaterialized = materializeFrozenMidiTakeRows({
            source: closingLiftSource,
            fragmentStartBeat: 0.05,
            fragmentEndBeat: 0.65,
            loopEnabled: true,
            loopLength: 0.3,
        });
        expect(closingLiftMaterialized).not.toBeNull();
        expect(closingLiftMaterialized!.controlChanges.map((row) => [row.id, row.beat])).toEqual([
            ['closing-lift', 0.35],
        ]);
        expect(
            verifyFrozenControllerAndBendParity({
                source: closingLiftSource,
                fragmentStartBeat: 0.05,
                fragmentEndBeat: 0.65,
                loopEnabled: true,
                loopLength: 0.3,
                clipOrder: 0,
                fragmentStartInSource: closingLiftMaterialized!.fragmentStartInSource,
                repeats: closingLiftMaterialized!.repeats,
                materializedNotes: closingLiftMaterialized!.notes,
                materializedControlChanges: closingLiftMaterialized!.controlChanges,
                materializedPitchBends: closingLiftMaterialized!.pitchBends,
            })
        ).not.toBeNull();

        const seamLoopSource = {
            sourceClipId: 'orig-seam-03-09',
            rows: {
                notes: {
                    present: true,
                    value: [{ id: 'head-note', pitch: 60, startBeat: 0.3, duration: 0.1, velocity: 100 }],
                },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'head-cc', controller: 1, value: 64, channel: 0, beat: 0.3 },
                        { id: 'closing-lift', controller: 64, value: 0, channel: 0, beat: 0.6 },
                    ],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0.3,
            sourceEndBeat: 0.6,
            phaseHeadBeat: 0.3,
            passLengthBeats: 0.3,
        };
        const seamLoopMaterialized = materializeFrozenMidiTakeRows({
            source: seamLoopSource,
            fragmentStartBeat: 0.3,
            fragmentEndBeat: 0.9,
            loopEnabled: true,
            loopLength: 0.3,
        });
        expect(seamLoopMaterialized).not.toBeNull();
        expect(seamLoopMaterialized!.repeats.map((r) => [r.absoluteOccurrenceIndex, r.startBeat, r.endBeat])).toEqual([
            [0, 0.3, 0.6],
            [1, 0.6, 0.9],
        ]);
        expect(seamLoopMaterialized!.notes.map((row) => [row.id, row.startBeat, row.duration])).toEqual([
            ['head-note', 0.3, 0.1],
        ]);
        expect(seamLoopMaterialized!.controlChanges.map((row) => [row.id, row.beat])).toEqual([
            ['head-cc', 0.3],
            ['closing-lift', 0.6],
        ]);
        expect(
            verifyFrozenControllerAndBendParity({
                source: seamLoopSource,
                fragmentStartBeat: 0.3,
                fragmentEndBeat: 0.9,
                loopEnabled: true,
                loopLength: 0.3,
                clipOrder: 0,
                fragmentStartInSource: seamLoopMaterialized!.fragmentStartInSource,
                repeats: seamLoopMaterialized!.repeats,
                materializedNotes: seamLoopMaterialized!.notes,
                materializedControlChanges: seamLoopMaterialized!.controlChanges,
                materializedPitchBends: seamLoopMaterialized!.pitchBends,
            })
        ).not.toBeNull();
    });
});

describe('materializeFrozenMidiTakeRows on a loop whose fragment end rounds past it', () => {
    it('flattens the take to rows', () => {
        const materialized = materializeFrozenMidiTakeRows({
            source: {
                sourceClipId: 'original',
                sourceEntryBeat: 0,
                sourceEndBeat: 64,
                phaseHeadBeat: 10_000,
                passLengthBeats: 64,
                rows: {
                    notes: {
                        present: true,
                        value: [
                            { id: 'head', pitch: 60, startBeat: 0, duration: 0.25, velocity: 100 },
                            { id: 'next-step', pitch: 60, startBeat: 2 / 3, duration: 0.25, velocity: 100 },
                        ],
                    },
                    controlChanges: { present: false, value: [] },
                    pitchBends: { present: false, value: [] },
                },
            },
            fragmentStartBeat: 10_000,
            fragmentEndBeat: 10_000 + 4 / 3,
            loopEnabled: true,
            loopLength: 2 / 3,
        });

        expect(materialized).not.toBeNull();
    });
});

describe('materializeFrozenMidiTakeRows on a last repeat that ends float steps short of its fragment', () => {
    it('keeps the pedal lift stored on the loop end', () => {
        const materialized = materializeFrozenMidiTakeRows({
            source: {
                sourceClipId: 'original',
                sourceEntryBeat: 0,
                sourceEndBeat: 64,
                phaseHeadBeat: 10_000,
                passLengthBeats: 64,
                rows: {
                    notes: { present: true, value: [] },
                    controlChanges: {
                        present: true,
                        value: [
                            { id: 'press', controller: 64, value: 127, channel: 0, beat: 1 / 15 },
                            { id: 'lift', controller: 64, value: 0, channel: 0, beat: 2 / 3 },
                        ],
                    },
                    pitchBends: { present: false, value: [] },
                },
            },
            fragmentStartBeat: 10_000,
            fragmentEndBeat: 10_000 + 4 / 3,
            loopEnabled: true,
            loopLength: 2 / 3,
        });

        expect(materialized?.controlChanges.filter((row) => row.value === 0).map((row) => row.beat)).toEqual([2 / 3]);
    });
});

describe('materializeFrozenMidiTakeRows on a fragment whose trailing repeat is dropped', () => {
    it('strips the pedal lift stored on the loop end', () => {
        const materialized = materializeFrozenMidiTakeRows({
            source: {
                sourceClipId: 'original',
                sourceEntryBeat: 0,
                sourceEndBeat: 4,
                phaseHeadBeat: 0,
                passLengthBeats: 4,
                rows: {
                    notes: { present: true, value: [] },
                    controlChanges: {
                        present: true,
                        value: [
                            { id: 'press', controller: 64, value: 127, channel: 0, beat: 1 },
                            { id: 'lift', controller: 64, value: 0, channel: 0, beat: 4 },
                        ],
                    },
                    pitchBends: { present: false, value: [] },
                },
            },
            fragmentStartBeat: 0,
            fragmentEndBeat: 8 + 5e-10,
            loopEnabled: true,
            loopLength: 4,
        });

        expect(materialized?.controlChanges.map((row) => [row.id, row.beat])).toEqual([['press', 1]]);
    });
});
