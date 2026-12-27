import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { EMPTY_STATE, note } from '../../../__tests__/prepareMidiClipFanOutStateFixtures';
import { midiStore } from '../../../stores/midiStore';
import { projectFrozenMidiTakeWindow } from '../../../stores/projectFrozenMidiTakeWindow';
import { hasFrozenMidiBendOwnerInversion } from '../hasFrozenMidiBendOwnerInversion';
import { prepareMidiClipFanOutState } from '../prepareMidiClipFanOutState';
import { projectClipControllerEvents } from '../projectClipControllerEvents';
import { projectMidiClipPlayback } from '../projectMidiClipPlayback';
import { verifyFrozenControllerAndBendParity } from '../verifyFrozenControllerAndBendParity';

describe('prepareMidiClipFanOutState', () => {
    beforeEach(() => {
        midiStore.set(EMPTY_STATE);
    });

    afterEach(() => {
        midiStore.set(EMPTY_STATE);
    });

    it('refuses when flattening a frozen take would invert note-own vs channel pitch-bend ownership at the head', () => {
        midiStore.set(EMPTY_STATE);

        // Case A: unbounded frozen take enters projectRowsAtSourceHead via pre-head RPN.
        // Pre-flatten: channel bend at beat 1 < note own bend at beat 2 -> bendOwner = 'note'.
        // Post-flatten: channel bend collapses to headBeat 4 > note own bend at beat 2 -> would flip to 'channel'.
        const caseASource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-own', 2, 60), duration: 4, pitchBend: 2000 }],
                },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-msb', controller: 101, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-lsb', controller: 100, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-data', controller: 6, value: 12, beat: 1, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-earlier', value: -4096, beat: 1, channel: 0 }],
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
                        targetClipId: 'frag-case-a',
                        frozenSource: caseASource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).toBeNull();

        // Case B: bounded frozen take crops crossing note to readStartBeat (4).
        // Pre-flatten: channel bend at beat 3 > note own bend at beat 2 -> bendOwner = 'channel'.
        // Post-flatten: cropped note moves to beat 4 >= channel bend at beat 3 -> would flip to 'note'.
        const caseBSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-own', 2, 60), duration: 4, pitchBend: 2000 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-later', value: -4096, beat: 3, channel: 0 }],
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
                        targetClipId: 'frag-case-b',
                        frozenSource: caseBSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).toBeNull();

        // Non-inverting control: channel bend at beat 1 < note own bend at beat 2, bounded at readStartBeat 4,
        // no RPNs -> note owns bend both before (1 < 2) and after (1 < 4), so flatten succeeds.
        const controlSource = {
            ...caseBSource,
            rows: {
                ...caseBSource.rows,
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-before-note', value: -4096, beat: 1, channel: 0 }],
                },
            },
        };
        const controlPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-control',
                    frozenSource: controlSource,
                    fragmentStartBeat: 4,
                    fragmentEndBeat: 8,
                },
            ],
        });
        expect(controlPlan).not.toBeNull();
        expect(controlPlan!.next.clips[1]!.data.notes.value).toMatchObject([
            { pitch: 60, startBeat: 4, duration: 2, pitchBend: 2000 },
        ]);
    });

    it('refuses wrapped loop-end note tails and earlier-pass folded notes whose bend ownership would invert', () => {
        midiStore.set(EMPTY_STATE);

        // Wrapped loop-end tail inversion: [4, 12) looped at loopLength 4 (loopEnd = 8), note [7, 9)
        // wraps onto beat 4 with shifted own bend at 3. Pre-flatten: pb at 1 < 3 (note wins).
        // Post-flatten: pre-head RPN collapses pb onto beat 4 > 3 (channel wins) -> must refuse.
        const wrappedTailInversionSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-wrap', 7, 60), duration: 2, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-msb', controller: 101, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-lsb', controller: 100, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-data', controller: 6, value: 12, beat: 1, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-early', value: -4096, beat: 1, channel: 0 }],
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
                        targetClipId: 'frag-wrap-invert',
                        frozenSource: wrappedTailInversionSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 12,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();

        // Earlier-pass folded note cropped by readStartBeat < fragmentStartInSource:
        // [4, 12) looped at loopLength 4, readStartBeat: 3, note [1, 3.5) with pitchBend: 2000
        // folds onto [7, 7.5) with own bend at 5 vs pb-mid at 6 (channel wins before, note wins after).
        const foldedReadStartInversionSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-folded', 1, 60), duration: 2.5, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-mid', value: -4096, beat: 6, channel: 0 }],
                },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
            readStartBeat: 3,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-folded-invert',
                        frozenSource: foldedReadStartInversionSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 12,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();
    });

    it('tracks expression.pitchBend points and channelScoped pitch bends accurately during bend-owner checks', () => {
        midiStore.set(EMPTY_STATE);

        // Expression-only own bend (no scalar pitchBend): point at 2 + 0.5 = 2.5 beats > pb at 1 -> note wins pre-flatten,
        // but pre-head RPN collapses pb onto 4 > 2.5 -> channel wins post-flatten -> must refuse.
        const exprInversionSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [
                        {
                            ...note('n-expr-only', 2, 60),
                            duration: 4,
                            expression: { pitchBend: [{ offsetBeats: 0.5, value: 3000 }] },
                        },
                    ],
                },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-msb', controller: 101, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-lsb', controller: 100, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-data', controller: 6, value: 12, beat: 1, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-1', value: -4096, beat: 1, channel: 0 }],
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
                        targetClipId: 'frag-expr-invert',
                        frozenSource: exprInversionSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).toBeNull();

        // Scalar pitchBend at 2 + expression point at 2 + 1.5 = 3.5 > channel bend at 3 with readStartBeat: 4:
        // note wins both before (3 < 3.5) and after (3 < 4) -> non-inverting, flattens cleanly.
        const exprPreservedSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [
                        {
                            ...note('n-expr-keep', 2, 60),
                            duration: 4,
                            pitchBend: 2000,
                            expression: { pitchBend: [{ offsetBeats: 1.5, value: 3000 }] },
                        },
                    ],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-3', value: -4096, beat: 3, channel: 0 }],
                },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
            readStartBeat: 4,
        };
        const exprKeepPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-expr-keep',
                    frozenSource: exprPreservedSource,
                    fragmentStartBeat: 4,
                    fragmentEndBeat: 8,
                },
            ],
        });
        expect(exprKeepPlan).not.toBeNull();
        expect(exprKeepPlan!.next.clips[1]!.data.notes.value).toMatchObject([
            { pitch: 60, startBeat: 4, duration: 2, pitchBend: 3000 },
        ]);

        // channelScoped: true pitch bend on channel 1 does not reach channel 0 crossing note -> flattens cleanly.
        const foreignScopedBendSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-ch0', 2, 60), duration: 4, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-ch1', value: -4096, beat: 3, channel: 1, channelScoped: true }],
                },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
            readStartBeat: 4,
        };
        const scopedPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-foreign-scoped',
                    frozenSource: foreignScopedBendSource,
                    fragmentStartBeat: 4,
                    fragmentEndBeat: 8,
                },
            ],
        });
        expect(scopedPlan).not.toBeNull();
        expect(scopedPlan!.next.clips[1]!.data.notes.value).toMatchObject([
            { pitch: 60, startBeat: 4, duration: 2, pitchBend: 2000, channel: 0 },
        ]);

        // Unscoped positive control: omitting channelScoped on channel 1 reaches channel 0 crossing note,
        // inverting channel (3 > 2) to note (3 < 4) -> must refuse.
        const unscopedBendSource = {
            ...foreignScopedBendSource,
            rows: {
                ...foreignScopedBendSource.rows,
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-ch1-unscoped', value: -4096, beat: 3, channel: 1 }],
                },
            },
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-unscoped-invert',
                        frozenSource: unscopedBendSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).toBeNull();

        // Post-atBeat expression point cutoff: expression point at 2 + 3 = 5 (> headBeat 4) must NOT
        // mask the inversion at headBeat 4 (scalar own bend at 2 < channel bend at 3 -> must refuse).
        const postHeadExprSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [
                        {
                            ...note('n-expr-late', 2, 60),
                            duration: 4,
                            pitchBend: 2000,
                            expression: { pitchBend: [{ offsetBeats: 3, value: 3000 }] },
                        },
                    ],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-3', value: -4096, beat: 3, channel: 0 }],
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
                        targetClipId: 'frag-expr-late-invert',
                        frozenSource: postHeadExprSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).toBeNull();
    });

    it('refuses earlier-pass wrapped tails and Repeat 1+ trailing-pass bend inversions while allowing truncated non-wrapping notes', () => {
        midiStore.set(EMPTY_STATE);

        // Earlier-pass wrapped tail A (unbounded + pre-head RPN):
        // [8, 16) loopLength 4, note [3, 5) wraps onto beat 8 with own bend at 7.
        // Pre-flatten: pb-early at 1 < 7 (note). Post-flatten: RPN collapses pb onto 8 > 7 (channel) -> refuse.
        const earlierPassUnboundedSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-early-wrap', 3, 60), duration: 2, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-msb', controller: 101, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-lsb', controller: 100, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-data', controller: 6, value: 12, beat: 1, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-early', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 8,
            sourceEndBeat: 12,
            phaseHeadBeat: 8,
            passLengthBeats: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-early-wrap-a',
                        frozenSource: earlierPassUnboundedSource,
                        fragmentStartBeat: 8,
                        fragmentEndBeat: 16,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();

        // Earlier-pass wrapped tail B (bounded readStartBeat: 3, zero RPNs):
        // [8, 16) loopLength 4, note [1, 5) wraps onto [8, 9) with own bend at 5 vs pb at 6 (channel).
        // Post-flatten: cropped note [3, 5) wraps with own bend at 7 vs pb at 6 (note) -> refuse.
        const earlierPassBoundedSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-early-bounded', 1, 60), duration: 4, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-6', value: -4096, beat: 6, channel: 0 }],
                },
            },
            sourceEntryBeat: 8,
            sourceEndBeat: 12,
            phaseHeadBeat: 8,
            passLengthBeats: 4,
            readStartBeat: 3,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-early-wrap-b',
                        frozenSource: earlierPassBoundedSource,
                        fragmentStartBeat: 8,
                        fragmentEndBeat: 16,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();

        // Non-wrapping readEndBeat truncation control (M4):
        // [4, 12) loopLength 4, readEndBeat: 8 truncates [7, 9) to [7, 8) before the loop seam,
        // so no tail wraps onto beat 4; pre-head RPN + pb at 1 does NOT invert [7, 8) -> flattens cleanly.
        const truncatedAtSeamSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-trunc', 7, 60), duration: 2, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-msb', controller: 101, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-lsb', controller: 100, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-data', controller: 6, value: 12, beat: 1, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-early', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readEndBeat: 8,
        };
        const truncatedPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-trunc-at-seam',
                    frozenSource: truncatedAtSeamSource,
                    fragmentStartBeat: 4,
                    fragmentEndBeat: 12,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(truncatedPlan).not.toBeNull();
        expect(truncatedPlan!.next.clips[1]!.data.notes.value).toMatchObject([
            { pitch: 60, startBeat: 7, duration: 1, pitchBend: 2000 },
        ]);

        // Repeat 1+ trailing-pass bend inversion A (crossing headBeat):
        // [4, 12) loopLength 4, readStartBeat: 6, note [3, 7), pb-late at 7.5.
        // On Repeat 1, note sounds at 10 with pre own bend 7 < 7.5 (channel) vs post own bend 10 > 7.5 (note) -> refuse.
        const repeat1HeadCrossSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-r1-head', 3, 60), duration: 4, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-late', value: -4096, beat: 7.5, channel: 0 }],
                },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
            readStartBeat: 6,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-r1-head-invert',
                        frozenSource: repeat1HeadCrossSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 12,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();

        // Repeat 1+ trailing-pass bend inversion B (folded readStartBeat):
        // [8, 16) loopLength 4, readStartBeat: 4.5, note [3, 5), pb-late at 11.5.
        // On Repeat 1, folded note sounds at 12.5 with pre own bend 11 < 11.5 (channel) vs post 12.5 > 11.5 (note) -> refuse.
        const repeat1FoldedSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-r1-fold', 3, 60), duration: 2, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-late', value: -4096, beat: 11.5, channel: 0 }],
                },
            },
            sourceEntryBeat: 8,
            sourceEndBeat: 12,
            phaseHeadBeat: 8,
            passLengthBeats: 4,
            readStartBeat: 4.5,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-r1-fold-invert',
                        frozenSource: repeat1FoldedSource,
                        fragmentStartBeat: 8,
                        fragmentEndBeat: 16,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();
    });

    it('accounts for preceding clips channel pitch bends across clip boundaries (and ignores muted preceding clips)', () => {
        midiStore.set({
            notesByClipId: { 'clip-0': [], 'clip-1': [] },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [{ id: 'pb-0', value: -4096, beat: 3.5, channel: 0 }],
            },
        });
        const laterBoundedFrozenSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-cross', 2, 60), duration: 4, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
            readStartBeat: 4,
        };

        // clip-0 [0, 4) emits pb-0 at 3.5: pre-flatten 3.5 > 2 (channel) vs post-flatten 3.5 > 4 (note) -> refuse.
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-0',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-1',
                        frozenSource: laterBoundedFrozenSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).toBeNull();

        // Muted clip-0 emits no channel pitch bends onto clip-1 -> flattens cleanly.
        const mutedPrecedingPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['clip-0', 'clip-1'],
            copies: [
                {
                    sourceClipId: 'clip-0',
                    targetClipId: 'frag-0',
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 4,
                    muted: true,
                },
                {
                    sourceClipId: 'clip-1',
                    targetClipId: 'frag-1',
                    frozenSource: laterBoundedFrozenSource,
                    fragmentStartBeat: 4,
                    fragmentEndBeat: 8,
                },
            ],
        });
        expect(mutedPrecedingPlan).not.toBeNull();
        expect(mutedPrecedingPlan!.next.clips[3]!.data.notes.value).toMatchObject([
            { pitch: 60, startBeat: 4, duration: 2, pitchBend: 2000 },
        ]);

        // Frozen clip-0 [0, 4) collapses pb-0 from beat 1 onto readStartBeat 2 (recordedBeat 1 -> 2),
        // inverting later unbounded frozen clip-1 [4, 8) whose crossing note [1.5, 5) has own bend at 1.5 -> refuse.
        const earlierCollapsedFrozenSource = {
            sourceClipId: 'orig-0',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-0-early', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 2,
        };
        const laterUnboundedFrozenSource = {
            sourceClipId: 'orig-1',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-cross-1', 1.5, 60), duration: 3.5, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-0',
                        frozenSource: earlierCollapsedFrozenSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-1',
                        frozenSource: laterUnboundedFrozenSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).toBeNull();
    });

    it('checks downstream non-frozen MIDI fragments for bend-owner inversions from earlier frozen takes', () => {
        const earlierCollapsedFrozenSource = {
            sourceClipId: 'orig-0',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-0-early', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 2,
        };

        // Non-frozen clip-1 [4, 8) with midiOffsetBeats: 4 and crossing note [1.5, 5.5) (pitchBend: 2000):
        // pre-flatten clip-0 bend has recordedBeat 1 < 1.5 (note), post-flatten collapses to 2 > 1.5 (channel) -> refuse.
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-nonfrozen-invert', 1.5, 60), duration: 4, pitchBend: 2000, channel: 0 }],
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
                        targetClipId: 'frag-0',
                        frozenSource: earlierCollapsedFrozenSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-1',
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                        midiOffsetBeats: 4,
                    },
                ],
            })
        ).toBeNull();

        // Non-inverting control: crossing note starts at 2.5 (> both 1 and 2) -> flattens cleanly.
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-nonfrozen-safe', 2.5, 60), duration: 3, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const safePlan = prepareMidiClipFanOutState({
            sourceClipIds: ['clip-0', 'clip-1'],
            copies: [
                {
                    sourceClipId: 'clip-0',
                    targetClipId: 'frag-0',
                    frozenSource: earlierCollapsedFrozenSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 4,
                },
                {
                    sourceClipId: 'clip-1',
                    targetClipId: 'frag-1',
                    fragmentStartBeat: 4,
                    fragmentEndBeat: 8,
                    midiOffsetBeats: 4,
                },
            ],
        });
        expect(safePlan).not.toBeNull();
        expect(safePlan!.next.clips[3]!.data.notes.value).toMatchObject([
            { pitch: 60, startBeat: 2.5, duration: 3, pitchBend: 2000 },
        ]);
    });

    it('accumulates cross-clip pitch bends in timeline order even when copies are passed out of order', () => {
        midiStore.set({
            notesByClipId: { 'clip-0': [], 'clip-1': [] },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [{ id: 'pb-0', value: -4096, beat: 3.5, channel: 0 }],
            },
        });
        const laterBoundedFrozenSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-cross', 2, 60), duration: 4, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
            readStartBeat: 4,
        };

        // Later copy passed BEFORE earlier copy still detects cross-clip bend-owner inversion -> refuse.
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-1',
                        frozenSource: laterBoundedFrozenSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-0',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                ],
            })
        ).toBeNull();

        // When non-inverting (earlier clip muted), returned next.clips preserves caller copies order.
        const orderedPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['clip-0', 'clip-1'],
            copies: [
                {
                    sourceClipId: 'clip-1',
                    targetClipId: 'frag-1',
                    frozenSource: laterBoundedFrozenSource,
                    fragmentStartBeat: 4,
                    fragmentEndBeat: 8,
                },
                {
                    sourceClipId: 'clip-0',
                    targetClipId: 'frag-0',
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 4,
                    muted: true,
                },
            ],
        });
        expect(orderedPlan).not.toBeNull();
        expect(orderedPlan!.next.clips.map((entry) => entry.clipId)).toEqual(['clip-0', 'clip-1', 'frag-1', 'frag-0']);
    });

    it('observes post-head expression cutoff, expression-only head bends, undefined note channels, segment sorting, frozen offset carry, muted frozen carry, and penultimate loop bends', () => {
        midiStore.set(EMPTY_STATE);

        // Probe 1 (post-startBeat cutoff on unbounded frozen take):
        // Crossing note [2, 6) has scalar pitchBend at 2 + expression point at 5 (> headBeat 4).
        // Pre-head RPN collapses pb at 1 onto 4: pre 1 < 2 (note) vs post 4 > 2 (channel) -> must refuse.
        const unboundedLateExprSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [
                        {
                            ...note('n-unbounded-late-expr', 2, 60),
                            duration: 4,
                            pitchBend: 2000,
                            expression: { pitchBend: [{ offsetBeats: 3, value: 3000 }] },
                        },
                    ],
                },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-msb', controller: 101, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-lsb', controller: 100, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-data', controller: 6, value: 12, beat: 1, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-1', value: -4096, beat: 1, channel: 0 }],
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
                        targetClipId: 'frag-probe-1',
                        frozenSource: unboundedLateExprSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).toBeNull();

        // Probe 2 (expression.pitchBend traversal on unbounded frozen take):
        // Crossing note [2, 6) has NO scalar pitchBend, only expression point at offsetBeats: 2 (beat 4 === headBeat).
        // Pre-head RPN collapses pb at 1 onto 4: pre 1 < 4 (note) AND post 4 <= 4 (note) -> must succeed.
        const unboundedExprAtHeadSource = {
            ...unboundedLateExprSource,
            rows: {
                ...unboundedLateExprSource.rows,
                notes: {
                    present: true,
                    value: [
                        {
                            ...note('n-unbounded-head-expr', 2, 60),
                            duration: 4,
                            expression: { pitchBend: [{ offsetBeats: 2, value: 3000 }] },
                        },
                    ],
                },
            },
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-probe-2',
                        frozenSource: unboundedExprAtHeadSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).not.toBeNull();

        // Probe 3 (noteChannel === undefined in bendReachesNoteChannel):
        // channelScoped: true bend on channel 1 reaches a crossing note with channel: undefined -> must refuse.
        const undefinedChannelNoteSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-undef-ch', 2, 60), duration: 4, pitchBend: 2000 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-ch1-scoped', value: -4096, beat: 3, channel: 1, channelScoped: true }],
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
                        targetClipId: 'frag-probe-3',
                        frozenSource: undefinedChannelNoteSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).toBeNull();

        // Probe 4 (compareSegments sorting when pre-flatten and post-flatten emit segments in different natural orders):
        // Unbounded looped take with wrapping note listed before earlier note:
        // projectFrozenMidiTakeWindow sorts folded notes by startBeat [n-late@0, n-early@1, n-late@3],
        // while projectClipMidiEvents keeps source order [n-late@0, n-late@3, n-early@1] -> must succeed.
        const unsortedSegmentsSource = {
            sourceClipId: 'orig-clip',
            rows: {
                notes: {
                    present: true,
                    value: [
                        { ...note('n-late', 3, 60), duration: 2 },
                        { ...note('n-early', 1, 64), duration: 1 },
                    ],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-mid', value: 1024, beat: 0.5, channel: 0 }],
                },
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
                        targetClipId: 'frag-probe-4',
                        frozenSource: unsortedSegmentsSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).not.toBeNull();

        // Probe 5 (preceding frozen clip non-zero source offset in projectCopyPitchBends):
        // clip-0 [0, 4) reads source [8, 12) with pb at source beat 11.5 (timeline 3.5);
        // unbounded clip-1 [4, 8) crossing note [2, 6) has channel win both pre and post (3.5 > 2) -> must succeed.
        const offsetFrozenPrecedingSource = {
            sourceClipId: 'orig-offset',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-offset', value: -4096, beat: 11.5, channel: 0 }],
                },
            },
            sourceEntryBeat: 8,
            sourceEndBeat: 12,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        const unboundedCrossingLaterSource = {
            sourceClipId: 'orig-later',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-cross-later', 2, 60), duration: 4, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-0',
                        frozenSource: offsetFrozenPrecedingSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-1',
                        frozenSource: unboundedCrossingLaterSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).not.toBeNull();

        // Probe 6 (muted preceding frozen clip must not emit preFlattenBends):
        // Muted clip-0 [0, 4) collapses pb at 1 onto 2; unbounded clip-1 [4, 8) note [0.5, 5) has own bend at 0.5.
        // Muted clip-0 emits no bends pre or post -> must succeed.
        const mutedFrozenPrecedingSource = {
            sourceClipId: 'orig-muted',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-muted', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 2,
        };
        const earlyOwnBendLaterSource = {
            sourceClipId: 'orig-early-own',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-early-own', 0.5, 60), duration: 4.5, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-0',
                        frozenSource: mutedFrozenPrecedingSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                        muted: true,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-1',
                        frozenSource: earlyOwnBendLaterSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).not.toBeNull();

        // Probe 7 (geometry.repeats.slice(-2) penultimate full repeat bend before partial final repeat):
        // Looped clip-0 [0, 10) loopLength 4 has partial Repeat 2 [8, 10) inheriting pb at 3 from Repeat 1 (timeline 7);
        // unbounded clip-1 [10, 14) crossing note [6, 12) has channel win both pre and post (7 > 6) -> must succeed.
        const partialFinalRepeatSource = {
            sourceClipId: 'orig-looped-prev',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-penultimate', value: -4096, beat: 3, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        const afterPartialLoopSource = {
            sourceClipId: 'orig-after-loop',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-after-loop', 6, 60), duration: 6, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 10,
            sourceEndBeat: 14,
            phaseHeadBeat: 10,
            passLengthBeats: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-0',
                        frozenSource: partialFinalRepeatSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 10,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-1',
                        frozenSource: afterPartialLoopSource,
                        fragmentStartBeat: 10,
                        fragmentEndBeat: 14,
                    },
                ],
            })
        ).not.toBeNull();
    });

    it('honors loopOriginBeat on preceding non-frozen clips, ownBends masking, Pass-1 wrapped inversions, and muted downstream non-frozen clips', () => {
        // 1. Preceding looped non-frozen clip with loopOriginBeat: 0 projects pb at content beat 1.5
        // with recordedBeat = 5.5 (inside (4, 9)), whereas dropping loopOriginBeat puts recordedBeat = 1.5 (< 4).
        midiStore.set({
            notesByClipId: { 'clip-0': [], 'clip-1': [] },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [{ id: 'pb-anchored', value: -4096, beat: 1.5, channel: 0 }],
            },
        });
        const anchoredLaterFrozenSource = {
            sourceClipId: 'orig-anchored-later',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-cross-9', 4, 60), duration: 7, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 9,
            sourceEndBeat: 13,
            phaseHeadBeat: 9,
            passLengthBeats: 4,
            readStartBeat: 9,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-anchored-0',
                        fragmentStartBeat: 6,
                        fragmentEndBeat: 9,
                        midiOffsetBeats: 6,
                        loopEnabled: true,
                        loopLength: 4,
                        loopOriginBeat: 0,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-anchored-1',
                        frozenSource: anchoredLaterFrozenSource,
                        fragmentStartBeat: 9,
                        fragmentEndBeat: 13,
                    },
                ],
            })
        ).toBeNull();

        // 2. Downstream non-frozen clip's own channel bend at beat 4 masks the earlier frozen clip's
        // collapsed bend (1 -> 2), so channel owns the crossing note [1.5, 5.5) both pre and post -> must succeed.
        const earlierCollapsedSource = {
            sourceClipId: 'orig-collapsed-0',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-0-early', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 2,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-masked', 1.5, 60), duration: 4, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-1': [{ id: 'pb-own-mask', value: 2048, beat: 4, channel: 0 }],
            },
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-mask-0',
                        frozenSource: earlierCollapsedSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-mask-1',
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                        midiOffsetBeats: 4,
                    },
                ],
            })
        ).not.toBeNull();

        // 3. Downstream looped non-frozen clip [4, 10) (loopOriginBeat: 2, loopLength: 4) with overlapping earlier
        // frozen clip [0, 5) collapsing pb from 2 onto 4.5: Pass 0 [4, 6) sees no bend at beat 4, while Pass 1 [6, 10)
        // wraps onto beat 6 with ownBendBeat = 2.5 (pre 2 < 2.5 vs post 4.5 > 2.5) -> must refuse.
        const overlappingCollapsedSource = {
            sourceClipId: 'orig-overlap-0',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-overlap', value: -4096, beat: 2, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 5,
            phaseHeadBeat: 0,
            passLengthBeats: 5,
            readStartBeat: 4.5,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-pass1-wrap', 2.5, 60), duration: 4, pitchBend: 2000, channel: 0 }],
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
                        targetClipId: 'frag-pass1-0',
                        frozenSource: overlappingCollapsedSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 5,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-pass1-1',
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 10,
                        midiOffsetBeats: 4,
                        loopEnabled: true,
                        loopLength: 4,
                        loopOriginBeat: 2,
                    },
                ],
            })
        ).toBeNull();

        // 4. Muted downstream non-frozen clip still enforces bend-owner parity (consistent with muted frozen targets).
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-muted-downstream', 1.5, 60), duration: 4, pitchBend: 2000, channel: 0 }],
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
                        targetClipId: 'frag-muted-down-0',
                        frozenSource: earlierCollapsedSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-muted-down-1',
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                        midiOffsetBeats: 4,
                        muted: true,
                    },
                ],
            })
        ).toBeNull();
    });

    it('collects all pre-flatten repeats symmetrically, checks overlapping later-starting clips, and extends past Pass 1 on overlapping external bends', () => {
        // 1A. Lossless overlapping 3-repeat frozen take [0, 12) (loopLength: 4) + [2, 4) non-frozen clip:
        // Repeat 0 emits pb at beat 1 both pre and post (uncollapsed). Slicing pre bends to (-2) would drop
        // Repeat 0 and spuriously refuse clip-1's crossing note [0, 3) -> must succeed.
        const threeRepeatLosslessSource = {
            sourceClipId: 'orig-3rep-lossless',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-r0', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-overlap-ok', 0, 60), duration: 3, pitchBend: 2000, channel: 0 }],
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
                        targetClipId: 'frag-3rep-ok-0',
                        frozenSource: threeRepeatLosslessSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 12,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-3rep-ok-1',
                        fragmentStartBeat: 2,
                        fragmentEndBeat: 4,
                        midiOffsetBeats: 2,
                    },
                ],
            })
        ).not.toBeNull();

        // 1B. Counterexample B: clip-neg [0, 2) has pb at 1.25 (> note ownBendBeat 1), while 3-repeat frozen
        // clip-0 [0, 12) collapses pb at 0.75 onto readStartBeat 1.5 (Repeat 0 pre 0.75 < 1 vs post 1.5 > 1).
        // Slicing pre bends to (-2) would drop Repeat 0 and fall back to clip-neg (1.25 > 1), missing the inversion -> must refuse.
        const threeRepeatCollapsedSource = {
            sourceClipId: 'orig-3rep-collapsed',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-r0-collapsed', value: -4096, beat: 0.75, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 1.5,
        };
        midiStore.set({
            notesByClipId: {
                'clip-neg': [],
                'clip-0': [],
                'clip-1': [{ ...note('n-overlap-inv', 1, 60), duration: 2, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-neg': [{ id: 'pb-neg', value: 2048, beat: 1.25, channel: 0 }],
            },
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-neg', 'clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-neg',
                        targetClipId: 'frag-neg',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 2,
                    },
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-3rep-inv-0',
                        frozenSource: threeRepeatCollapsedSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 12,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-3rep-inv-1',
                        fragmentStartBeat: 2,
                        fragmentEndBeat: 4,
                        midiOffsetBeats: 2,
                    },
                ],
            })
        ).toBeNull();

        // 2. Overlapping later-starting clip: clip-0 [0, 8) frozen (readStartBeat: 4, note [1, 6)) overlaps
        // later-starting non-frozen clip-1 [2, 6) carrying pb at timeline beat 3 (pre 3 > 1 channel vs post 3 < 4 note).
        // Two-pass bend collection catches the inversion even though clip-1 starts after clip-0 -> must refuse.
        const earlierWideFrozenSource = {
            sourceClipId: 'orig-wide-0',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-wide-cross', 1, 60), duration: 5, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 4,
        };
        midiStore.set({
            notesByClipId: { 'clip-0': [], 'clip-1': [] },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-1': [{ id: 'pb-later-start', value: -4096, beat: 3, channel: 0 }],
            },
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-wide-0',
                        frozenSource: earlierWideFrozenSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-later-start-1',
                        fragmentStartBeat: 2,
                        fragmentEndBeat: 6,
                        midiOffsetBeats: 2,
                    },
                ],
            })
        ).toBeNull();

        // 3. Pass-2 overlap inversion (both non-frozen AND frozen 3-pass clip-1 [4, 16) loopLength: 4):
        // clip-0 [0, 11) collapses pb at 2 onto readStartBeat 10.5. Passes 0 ([4, 8)) and 1 ([8, 12)) only start
        // segments at beats 4, 5, 8, 9 (< 10.5), while Pass 2 wraps onto beat 12 with ownBendBeat 9
        // (pre 2 < 9 note vs post 10.5 > 9 channel) -> both non-frozen and frozen clip-1 must refuse.
        const pass2ExternalSource = {
            sourceClipId: 'orig-pass2-ext',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-pass2-ext', value: -4096, beat: 2, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 11,
            phaseHeadBeat: 0,
            passLengthBeats: 11,
            readStartBeat: 10.5,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-pass2-nf', 5, 60), duration: 4, pitchBend: 2000, channel: 0 }],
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
                        targetClipId: 'frag-pass2-ext-0',
                        frozenSource: pass2ExternalSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 11,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-pass2-nf-1',
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 16,
                        midiOffsetBeats: 4,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();

        const pass2FrozenTargetSource = {
            sourceClipId: 'orig-pass2-frozen',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-pass2-fr', 5, 60), duration: 4, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 4,
            sourceEndBeat: 8,
            phaseHeadBeat: 4,
            passLengthBeats: 4,
        };
        midiStore.set(EMPTY_STATE);
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-pass2-ext-0',
                        frozenSource: pass2ExternalSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 11,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-pass2-fr-1',
                        frozenSource: pass2FrozenTargetSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 16,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();
    });

    it('preserves clipOrder tie-breaking on same-beat overlapping bends', () => {
        // Copy 0 (clipOrder 0): looped [0, 4) midiOffsetBeats: 1, loopLength: 2, pb0 at 0.2 (Pass 1 carries onto beat 2
        // with recordedBeat 1.2) and note [2.5, 3.5) (Pass 1 wrapped tail at beat 2 has ownBendBeat 1.5).
        // Copy 1 (clipOrder 1): frozen [2, 4) with RPN 0 at 0.5 and pb1 at 1.0 (pre beat 2 recordedBeat 1.0, post beat 2
        // recordedBeat 2.0). At beat 2, Copy 1 (clipOrder 1) outranks Copy 0 (clipOrder 0), flipping 1.0 < 1.5 -> 2.0 > 1.5.
        midiStore.set({
            notesByClipId: {
                'clip-0': [{ ...note('n-tie', 2.5, 60), duration: 1, pitchBend: 500, channel: 0 }],
                'clip-1': [],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [{ id: 'pb-0-tie', value: -2048, beat: 0.2, channel: 0 }],
            },
        });
        const tieFrozenSource = {
            sourceClipId: 'orig-tie-1',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-msb', controller: 101, value: 0, beat: 0.5, channel: 0 },
                        { id: 'rpn-lsb', controller: 100, value: 0, beat: 0.5, channel: 0 },
                        { id: 'rpn-data', controller: 6, value: 12, beat: 0.5, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-1-tie', value: 4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-tie-0',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                        midiOffsetBeats: 1,
                        loopEnabled: true,
                        loopLength: 2,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-tie-1',
                        frozenSource: tieFrozenSource,
                        fragmentStartBeat: 2,
                        fragmentEndBeat: 4,
                    },
                ],
            })
        ).toBeNull();
    });

    it('folds near-onset expression pitchBend points in pre-flatten parity, checks fast-path RPN 0 bend range, kills +1 ULP tie and spanless sub-tolerance probes', () => {
        midiStore.set(EMPTY_STATE);

        // 1. Item 2: uncropped and cropped notes with expression.pitchBend within SAME_BEAT_TOLERANCE of onset
        // must not falsely refuse when a preceding channel bend sits earlier on the timeline.
        const nearOnsetBendSource = {
            sourceClipId: 'orig-near-onset',
            rows: {
                notes: {
                    present: true,
                    value: [
                        {
                            ...note('n-near-onset', 2, 60),
                            channel: 0,
                            expression: { pitchBend: [{ offsetBeats: 5e-10, value: 2000 }] },
                        },
                    ],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-earlier', value: 4096, beat: 1, channel: 0 }],
                },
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
                        targetClipId: 'frag-near-onset',
                        frozenSource: nearOnsetBendSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                ],
            })
        ).not.toBeNull();

        // Cropped crossing note whose sliced expression.pitchBend lands at +5e-10 past headBeat = 2:
        const croppedNearOnsetSource = {
            sourceClipId: 'orig-cropped-near-onset',
            rows: {
                notes: {
                    present: true,
                    value: [
                        {
                            ...note('n-crop-near', 1, 60),
                            duration: 3,
                            channel: 0,
                            expression: { pitchBend: [{ offsetBeats: 1 + 5e-10, value: 2000 }] },
                        },
                    ],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-carry', value: 4096, beat: 1.5, channel: 0 }],
                },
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
                        targetClipId: 'frag-cropped-near-onset',
                        frozenSource: croppedNearOnsetSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                ],
            })
        ).not.toBeNull();

        // 2. Item 3: fast path (no readStartBeat, no rpnBeforeHead) with readEndBeat = 4 dropping a
        // same-tolerance RPN 0 (12 semitones) at 4 - 8e-10 that governed a bend at 4 - 1.5e-9 -> must refuse.
        const fastPathRpnSource = {
            sourceClipId: 'orig-fast-rpn',
            rows: {
                notes: { present: true, value: [note('n-1', 1, 60)] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-msb', controller: 101, value: 0, beat: 4 - 8e-10, channel: 0 },
                        { id: 'rpn-lsb', controller: 100, value: 0, beat: 4 - 8e-10, channel: 0 },
                        { id: 'rpn-val', controller: 6, value: 12, beat: 4 - 8e-10, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-near-end', value: 4096, beat: 4 - 1.5e-9, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readEndBeat: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-fast-rpn',
                        frozenSource: fastPathRpnSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                ],
            })
        ).toBeNull();
        // Positive control: RPN 0 matching the default 2 semitones preserves range parity and flattens cleanly.
        const fastPathSameRangeSource = {
            ...fastPathRpnSource,
            sourceClipId: 'orig-fast-rpn-default',
            rows: {
                ...fastPathRpnSource.rows,
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-msb', controller: 101, value: 0, beat: 4 - 8e-10, channel: 0 },
                        { id: 'rpn-lsb', controller: 100, value: 0, beat: 4 - 8e-10, channel: 0 },
                        { id: 'rpn-val', controller: 6, value: 2, beat: 4 - 8e-10, channel: 0 },
                    ],
                },
            },
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-fast-rpn-ok',
                        frozenSource: fastPathSameRangeSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                    },
                ],
            })
        ).not.toBeNull();

        // 3. Item 4a (+1 ULP higher-clipOrder bend tie): Copy 0 emits pb-0 at 6.666666666666666 (1 ULP before 20/3),
        // Copy 1 (frozen) emits pb-1 at 20/3 = 6.666666666666667 (+1 ULP after pb-0). Copy 1 (higher clipOrder)
        // must supersede Copy 0 within SAME_BEAT_TOLERANCE, exposing the recordedBeat inversion on Copy 2!
        const plusOneUlpFrozenSource = {
            sourceClipId: 'orig-plus-ulp-1',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-1', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 10,
            phaseHeadBeat: 0,
            passLengthBeats: 10,
            readStartBeat: 20 / 3,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [],
                'clip-2': [{ ...note('n-plus-ulp', 5, 60), duration: 4, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [{ id: 'pb-0', value: 4096, beat: 4 + (3 - 1 / 3), channel: 0 }],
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
                        targetClipId: 'frag-ulp-0',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 10,
                        midiOffsetBeats: 0,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-ulp-1',
                        frozenSource: plusOneUlpFrozenSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 10,
                    },
                    {
                        sourceClipId: 'clip-2',
                        targetClipId: 'frag-ulp-2',
                        fragmentStartBeat: 7,
                        fragmentEndBeat: 10,
                        midiOffsetBeats: 7,
                    },
                ],
            })
        ).toBeNull();

        // 4. Item 4b (spanless sub-tolerance frozen copy CC / pitchBend refusal):
        midiStore.set(EMPTY_STATE);
        const spanlessSubTolCcSource = {
            sourceClipId: 'orig-spanless-cc',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-before', controller: 64, value: 127, beat: 1, channel: 0 }],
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
                        targetClipId: 'frag-spanless-cc',
                        frozenSource: spanlessSubTolCcSource,
                    },
                ],
            })
        ).toBeNull();

        const spanlessSubTolPbSource = {
            ...spanlessSubTolCcSource,
            sourceClipId: 'orig-spanless-pb',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-before', value: 2048, beat: 1, channel: 0 }],
                },
            },
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-spanless-pb',
                        frozenSource: spanlessSubTolPbSource,
                    },
                ],
            })
        ).toBeNull();

        const spanlessSubTolAfterOnlySource = {
            ...spanlessSubTolCcSource,
            sourceClipId: 'orig-spanless-after',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-after', controller: 64, value: 127, beat: 3, channel: 0 }],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-after', value: 2048, beat: 3, channel: 0 }],
                },
            },
        };
        const spanlessAfterPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-spanless-after',
                    frozenSource: spanlessSubTolAfterOnlySource,
                },
            ],
        });
        expect(spanlessAfterPlan).not.toBeNull();
        expect(spanlessAfterPlan!.next.clips[1]!.data.controlChanges.value).toEqual([]);
        expect(spanlessAfterPlan!.next.clips[1]!.data.pitchBends.value).toEqual([]);
    });

    it('sorts out-of-order pre-head RPNs, checks external bends within +SAME_BEAT_TOLERANCE, and enforces spanless readEnd boundaries', () => {
        // 1. Unsorted pre-head RPN beat ordering (`.toSorted` in resolveHeadControlAndBendRows):
        // Beat 2 RPN 0 = +/-12 is listed BEFORE beat 1 RPN 0 = +/-2. Chronological order at headBeat = 3
        // must yield range +/-12 (not +/-2), matching the bend at beat 4 and succeeding with CC6 = 12.
        const unsortedRpnSource = {
            sourceClipId: 'orig-unsorted-rpn',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-b2-msb', controller: 101, value: 0, beat: 2, channel: 0 },
                        { id: 'rpn-b2-lsb', controller: 100, value: 0, beat: 2, channel: 0 },
                        { id: 'rpn-b2-data', controller: 6, value: 12, beat: 2, channel: 0 },
                        { id: 'rpn-b1-msb', controller: 101, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-b1-lsb', controller: 100, value: 0, beat: 1, channel: 0 },
                        { id: 'rpn-b1-data', controller: 6, value: 2, beat: 1, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-after-head', value: 2048, beat: 4, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 6,
            phaseHeadBeat: 0,
            passLengthBeats: 6,
            readStartBeat: 3,
        };
        midiStore.set({
            notesByClipId: { 'host-clip': [] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const unsortedRpnPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-unsorted-rpn',
                    frozenSource: unsortedRpnSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 6,
                },
            ],
        });
        expect(unsortedRpnPlan).not.toBeNull();
        const dataEntryAtHead = unsortedRpnPlan!.next.clips[1]!.data.controlChanges.value.find(
            (row) => row.controller === 6
        );
        expect(dataEntryAtHead?.value).toBe(12);
        expect(dataEntryAtHead?.beat).toBe(3);

        // 2. External bend within `(clipEndBeat, clipEndBeat + SAME_BEAT_TOLERANCE]` on a 3-pass looped non-frozen clip:
        // Copy 0 (frozen [0, 12), readStartBeat = 8 + 5e-10) collapses its beat-2 bend onto 8 + 5e-10.
        // Copy 1 (non-frozen [0, 8 + 2e-10), loopLength 4) wraps a note tail onto Pass 2 at startBeat = 8 (ownBendBeat = 7).
        // Copy 0's bend sits past clipEndBeat = 8 + 2e-10 but within +SAME_BEAT_TOLERANCE, flipping Pass 2's bend owner.
        const tolBoundaryFrozenSource = {
            sourceClipId: 'orig-ext-bend-tol',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-tol-0', value: -4096, beat: 2, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 12,
            phaseHeadBeat: 0,
            passLengthBeats: 12,
            readStartBeat: 8 + 5e-10,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-pass2-wrap', 3, 60), duration: 2, pitchBend: 2000, channel: 0 }],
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
                        targetClipId: 'frag-tol-0',
                        frozenSource: tolBoundaryFrozenSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 12,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-tol-1',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8 + 2e-10,
                        midiOffsetBeats: 0,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();

        // 3. Spanless sub-tolerance pedal-lift proximity guard (`Math.abs(row.beat - readEnd) <= SAME_BEAT_TOLERANCE`):
        // A sustain lift at beat 3 (strictly past readEndBeat + SAME_BEAT_TOLERANCE) is outside the sub-tolerance
        // window [2, 2 + 5e-10) and must not falsely trigger refusal.
        const lateLiftSpanlessSource = {
            sourceClipId: 'orig-spanless-late-lift',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-late-lift', controller: 64, value: 0, beat: 3, channel: 0 }],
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
        midiStore.set({
            notesByClipId: { 'host-clip': [] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const lateLiftPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-spanless-late-lift',
                    frozenSource: lateLiftSpanlessSource,
                },
            ],
        });
        expect(lateLiftPlan).not.toBeNull();
        expect(lateLiftPlan!.next.clips[1]!.data.controlChanges.value).toEqual([]);

        // 4. Spanless exact `beat === readEnd` strict `< readEnd` boundaries for non-lift CC and pitch bend:
        // Neither a non-lift CC nor a pitch bend at exact `beat === readEndBeat` emits on the half-open window.
        const exactReadEndSpanlessSource = {
            sourceClipId: 'orig-spanless-at-end',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-at-read-end', controller: 64, value: 127, beat: 2 + 5e-10, channel: 0 }],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-at-read-end', value: 2048, beat: 2 + 5e-10, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            readStartBeat: 2,
            readEndBeat: 2 + 5e-10,
        };
        const exactReadEndPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['host-clip'],
            copies: [
                {
                    sourceClipId: 'host-clip',
                    targetClipId: 'frag-spanless-at-end',
                    frozenSource: exactReadEndSpanlessSource,
                },
            ],
        });
        expect(exactReadEndPlan).not.toBeNull();
        expect(exactReadEndPlan!.next.clips[1]!.data.controlChanges.value).toEqual([]);
        expect(exactReadEndPlan!.next.clips[1]!.data.pitchBends.value).toEqual([]);
    });

    it('preserves channelScoped isolation and clipOrder tie-breaking across all pre- and post-flatten bend projections', () => {
        // 1. `collectPreFlattenAllRepeatBends` (`channelScoped: bend.channelScoped === true`):
        // Copy 0 (frozen [0, 8), readStartBeat 4) carries a channelScoped ch-1 bend at beat 3 (collapses to 4).
        // Copy 1 (non-frozen [4, 8), midiOffsetBeats 4) has a ch-0 crossing note (`ownBendBeat = 2 < 3`).
        // Channel-1 scoped bend must not reach ch-0 in pre-flatten bends -> lossless flatten succeeds.
        const preScopedFrozenSource = {
            sourceClipId: 'orig-pre-scoped-ch1',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-ch1-scoped', value: -4096, beat: 3, channel: 1, channelScoped: true }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 4,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-ch0-cross', 2, 60), duration: 4, pitchBend: 2000, channel: 0 }],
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
                        targetClipId: 'frag-pre-scoped-0',
                        frozenSource: preScopedFrozenSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-pre-scoped-1',
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                        midiOffsetBeats: 4,
                    },
                ],
            })
        ).not.toBeNull();

        // 2. `projectCopyPitchBends` (`channelScoped: bend.channelScoped === true`):
        // Copy 0 (non-frozen [0, 4)) carries a channelScoped ch-1 bend at beat 3.
        // Copy 1 (frozen [0, 8), readStartBeat 4) clips a ch-0 note (`startBeat: 2 -> 4`), advancing its
        // ownBendBeat from 2 to 4 across beat 3. Because Copy 0's bend is scoped to ch-1, ch-0 is unaffected.
        const downstreamFrozenCh0Source = {
            sourceClipId: 'orig-downstream-ch0',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-f-ch0', 2, 60), duration: 4, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 4,
        };
        midiStore.set({
            notesByClipId: { 'clip-0': [], 'clip-1': [] },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [{ id: 'pb-nf-ch1', value: -4096, beat: 3, channel: 1, channelScoped: true }],
                'clip-1': [],
            },
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-proj-scoped-0',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                        midiOffsetBeats: 0,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-proj-scoped-1',
                        frozenSource: downstreamFrozenCh0Source,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).not.toBeNull();

        // 3. `collectPostFlattenRepeats` (`channelScoped: bend.channelScoped === true`):
        // Single frozen copy [4, 8) without readStartBeat carries a crossing ch-0 note (`ownBendBeat = 2`)
        // alongside a channelScoped ch-1 bend at beat 3 (`recordedBeat = 3 > 2`). Post-flatten repeats
        // must keep `channelScoped: true` so the ch-1 bend never captures the ch-0 note.
        const selfScopedFrozenSource = {
            sourceClipId: 'orig-self-scoped-ch1',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-ch0-own', 2, 60), duration: 4, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-self-ch1', value: -4096, beat: 3, channel: 1, channelScoped: true }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
        };
        midiStore.set({
            notesByClipId: { 'host-clip': [] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-self-scoped',
                        frozenSource: selfScopedFrozenSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).not.toBeNull();

        // 4. `projectNonFrozenOwnBends` (`channelScoped: bend.channelScoped === true`):
        // Copy 0 (frozen [0, 8), readStartBeat 4) collapses a ch-0 bend from beat 1 onto beat 4.
        // Copy 1 (non-frozen [5, 8), midiOffsetBeats 5) holds an affected ch-0 crossing note (`ownBendBeat = 2`)
        // AND a later channelScoped ch-1 own bend at beat 4.5 (carried onto 5). The ch-1 bend must not mask
        // Copy 0's ch-0 inversion, so flatten must refuse (`null`).
        const collapsingCh0Source = {
            sourceClipId: 'orig-ch0-collapse',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-ch0-collapse', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 4,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-ch0-affected', 2, 60), duration: 5, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [],
                'clip-1': [{ id: 'pb-own-ch1-scoped', value: 4096, beat: 4.5, channel: 1, channelScoped: true }],
            },
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-nf-own-scoped-0',
                        frozenSource: collapsingCh0Source,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-nf-own-scoped-1',
                        fragmentStartBeat: 5,
                        fragmentEndBeat: 8,
                        midiOffsetBeats: 5,
                    },
                ],
            })
        ).toBeNull();

        // 5. `collectPreFlattenRepeats` & `collectPostFlattenRepeats` (`clipOrder: input.clipOrder`):
        // Copy 0 occupies index 0. Copy 1 (non-frozen [0, 8), index 1) emits a bend at beat 4 (`recordedBeat = 4`).
        // Copy 2 (frozen [4, 8), index 2) carries its own bend onto beat 4 (`recordedBeat = 1`) and a crossing note
        // (`ownBendBeat = 2`). Index 2 beats index 1 on both pre and post repeats -> lossless flatten succeeds;
        // mutating either pre or post `clipOrder` to 0 lets Copy 1 beat Copy 2 on one side only and falsely refuses.
        const copy2FrozenTieSource = {
            sourceClipId: 'orig-copy2-tie',
            rows: {
                notes: {
                    present: true,
                    value: [{ ...note('n-copy2', 2, 60), duration: 4, pitchBend: 2000, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-copy2', value: 4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
        };
        midiStore.set({
            notesByClipId: { 'clip-0': [], 'clip-1': [], 'clip-2': [] },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [],
                'clip-1': [{ id: 'pb-copy1', value: -4096, beat: 4, channel: 0 }],
                'clip-2': [],
            },
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1', 'clip-2'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-tie-pad-0',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 1,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-tie-ext-1',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                        midiOffsetBeats: 0,
                    },
                    {
                        sourceClipId: 'clip-2',
                        targetClipId: 'frag-tie-frozen-2',
                        frozenSource: copy2FrozenTieSource,
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                    },
                ],
            })
        ).not.toBeNull();

        // 6. `projectNonFrozenOwnBends` (`clipOrder: input.clipOrder`):
        // Copy 0 occupies index 0. Copy 1 (frozen [0, 8), index 1, readStartBeat 4) collapses a bend from beat 1
        // onto beat 4. Copy 2 (non-frozen [4, 8), index 2, midiOffsetBeats 4) carries its own bend onto beat 4
        // (`recordedBeat = 3`) over a crossing note (`ownBendBeat = 2`). Index 2 beats index 1 in both pre and post
        // so Copy 1's collapse is masked -> lossless flatten succeeds; mutating `:367` to 0 lets Copy 1 win and refuses.
        const copy1CollapseSource = {
            sourceClipId: 'orig-copy1-collapse',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-f-copy1', value: -4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 4,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [],
                'clip-2': [{ ...note('n-nf-copy2', 2, 60), duration: 4, pitchBend: 2000, channel: 0 }],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [],
                'clip-1': [],
                'clip-2': [{ id: 'pb-own-copy2', value: 4096, beat: 3, channel: 0 }],
            },
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1', 'clip-2'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-nf-order-0',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 1,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-nf-order-1',
                        frozenSource: copy1CollapseSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                    },
                    {
                        sourceClipId: 'clip-2',
                        targetClipId: 'frag-nf-order-2',
                        fragmentStartBeat: 4,
                        fragmentEndBeat: 8,
                        midiOffsetBeats: 4,
                    },
                ],
            })
        ).not.toBeNull();
    });

    it('tracks max overlapping external bend across pre/post, checks post-only external bends on frozen consumers, and refuses exact loopEnd-tol readStart wraps', () => {
        // 1. `findLatestOverlappingExternalBendBeat` (`&& (latest === undefined || bend.beat > latest)`):
        // Copy 0 (frozen [0.3, 1.8), loopLength 0.3, sourceEntryBeat 0.1, phaseHeadBeat 0.2) carries an early bend
        // at 0.205 (so postBends is non-empty and ends at 1.505 < 1.55) AND a bend at 0.5 - 1e-9 (emitted in preBends
        // up to ~1.8 on repeats 3 and 4). Copy 1 (non-frozen [1.55, 2.1), loopLength 0.1) flips ownership only on
        // Pass 3 (`startBeat = 1.85`, `ownBendBeat = 1.77`); keeping max beat instead of overwriting with postBends'
        // earlier 1.505 is required to expand checked passes onto Pass 3 and refuse (`null`).
        const preLaterThanPostFrozenSource = {
            sourceClipId: 'orig-pre-later-than-post',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [
                        { id: 'pb-early-both', value: 1024, beat: 0.205, channel: 0 },
                        { id: 'pb-late-pre-only', value: -4096, beat: 0.5 - 1e-9, channel: 0 },
                    ],
                },
            },
            sourceEntryBeat: 0.1,
            sourceEndBeat: 1,
            phaseHeadBeat: 0.2,
            passLengthBeats: 1,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-pass3-pre', 0.02, 60), duration: 0.1, pitchBend: 2000, channel: 0 }],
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
                        targetClipId: 'frag-pre-max-0',
                        frozenSource: preLaterThanPostFrozenSource,
                        fragmentStartBeat: 0.3,
                        fragmentEndBeat: 1.8,
                        loopEnabled: true,
                        loopLength: 0.3,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-pre-max-1',
                        fragmentStartBeat: 1.55,
                        fragmentEndBeat: 2.1,
                        midiOffsetBeats: 0,
                        loopEnabled: true,
                        loopLength: 0.1,
                    },
                ],
            })
        ).toBeNull();

        // 2. `hasAnyFrozenBendInput` (`|| input.postPrecedingPitchBends.length > 0`):
        // Copy 0 (frozen [1/3, 4/3), sourceEntryBeat 0.1, phaseHeadBeat 0.2, bend at 1.233333332333333) emits
        // `preBends = []` and `postBends = [beat ~1.3333]`. Downstream frozen Copy 1 ([1.5, 4)) carries NO own
        // pitch bends and a crossing note with `expression.pitchBend` (`ownBendBeat = 1.0 < 1.3333`), so
        // `postPrecedingPitchBends.length > 0` is the sole trigger that enters inversion detection and refuses.
        const postOnlyProducerSource = {
            sourceClipId: 'orig-post-only-producer',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-post-only-emit', value: -4096, beat: 1.233333332333333, channel: 0 }],
                },
            },
            sourceEntryBeat: 0.1,
            sourceEndBeat: 4,
            phaseHeadBeat: 0.2,
            passLengthBeats: 4,
        };
        const bendlessFrozenConsumerSource = {
            sourceClipId: 'orig-bendless-frozen-consumer',
            rows: {
                notes: {
                    present: true,
                    value: [
                        {
                            id: 'n-frozen-expr-cross',
                            pitch: 60,
                            startBeat: 1,
                            duration: 2,
                            velocity: 100,
                            channel: 0,
                            expression: { pitchBend: [{ offsetBeats: 0.25, value: 2000 }] },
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
        };
        midiStore.set({
            notesByClipId: { 'clip-0': [], 'clip-1': [] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-post-only-0',
                        frozenSource: postOnlyProducerSource,
                        fragmentStartBeat: 1 / 3,
                        fragmentEndBeat: 4 / 3,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-post-only-1',
                        frozenSource: bendlessFrozenConsumerSource,
                        fragmentStartBeat: 1.5,
                        fragmentEndBeat: 4,
                    },
                ],
            })
        ).toBeNull();

        // 3. `hasDroppedWrappedTail` (`clipped.startBeat >= loopEndSourceBeat - SAME_BEAT_TOLERANCE`):
        // Exact `readStartBeat = loopEndSourceBeat - 1e-9` clips note [3, 5) to `clipped.startBeat = 4 - 1e-9`,
        // which must still refuse (`null`) on the `>=` boundary rather than passing under strict `>`.
        const exactTolWrapSource = {
            sourceClipId: 'orig-exact-tol-wrap',
            rows: {
                notes: {
                    present: true,
                    value: [{ id: 'n-exact-tol-wrap', pitch: 60, startBeat: 3, duration: 2, velocity: 100 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 8,
            phaseHeadBeat: 0,
            passLengthBeats: 8,
            readStartBeat: 4 - 1e-9,
        };
        midiStore.set({
            notesByClipId: { 'host-clip': [] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-exact-tol-wrap',
                        frozenSource: exactTolWrapSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 8,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();
    });

    it('ranks same-beat clipOrder in timeline order when copies are passed reversed and enforces exact/ULP lastWindowEnd tail tolerance', () => {
        // 1. Reversed-order same-beat tie-breaking (`materializeAllCopies` assigns clipOrder from sorted timeline rank):
        // Same two overlapping clips as `preserves clipOrder tie-breaking on same-beat overlapping bends`,
        // passed in reversed caller order (`[2, 4)` before `[0, 4)`). Timeline rank must still place `[2, 4)`
        // after `[0, 4)` so `[2, 4)` outranks `[0, 4)` at beat 2 and detects the bend-owner inversion (`null`).
        midiStore.set({
            notesByClipId: {
                'clip-0': [{ ...note('n-tie-rev', 2.5, 60), duration: 1, pitchBend: 500, channel: 0 }],
                'clip-1': [],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [{ id: 'pb-0-tie-rev', value: -2048, beat: 0.2, channel: 0 }],
            },
        });
        const reversedTieFrozenSource = {
            sourceClipId: 'orig-tie-rev',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [
                        { id: 'rpn-rev-msb', controller: 101, value: 0, beat: 0.5, channel: 0 },
                        { id: 'rpn-rev-lsb', controller: 100, value: 0, beat: 0.5, channel: 0 },
                        { id: 'rpn-rev-data', controller: 6, value: 12, beat: 0.5, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-1-tie-rev', value: 4096, beat: 1, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-tie-rev-1',
                        frozenSource: reversedTieFrozenSource,
                        fragmentStartBeat: 2,
                        fragmentEndBeat: 4,
                    },
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-tie-rev-0',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4,
                        midiOffsetBeats: 1,
                        loopEnabled: true,
                        loopLength: 2,
                    },
                ],
            })
        ).toBeNull();

        // 2. `hasPartialOrDroppedSubToleranceControls` (`headBeat >= lastWindowEnd - SAME_BEAT_TOLERANCE`):
        // (a) Exact boundary: `headBeat = 1e-9 === lastWindowEnd - 1e-9` (`lastWindowEnd = 2e-9`) with carried CC at 0 -> null.
        const exactLastBoundarySource = {
            sourceClipId: 'orig-exact-last-boundary',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-last-exact', controller: 64, value: 127, beat: 0, channel: 0 }],
                },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: -4,
            passLengthBeats: 4,
            readStartBeat: 1e-9,
        };
        midiStore.set({
            notesByClipId: { 'host-clip': [] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-exact-last-boundary',
                        frozenSource: exactLastBoundarySource,
                        fragmentStartBeat: -4,
                        fragmentEndBeat: 2e-9,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();

        // (b) Positive-beat ULP witness: `fragment = [0, 6 + 1e-9)`, `loopLength = 4`, `readStartBeat = 2`
        // gives `lastWindowEnd = 2.000000001000000082740371`, so `Math.abs(headBeat - lastWindowEnd) > 1e-9`
        // by 1 ULP while `headBeat >= lastWindowEnd - SAME_BEAT_TOLERANCE` is true (matching `projectMidiClipWindow`).
        const positiveUlpTailSource = {
            sourceClipId: 'orig-positive-ulp-tail',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc-ulp-tail', controller: 64, value: 127, beat: 0, channel: 0 }],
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
                        targetClipId: 'frag-positive-ulp-tail',
                        frozenSource: positiveUlpTailSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 6 + 1e-9,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).toBeNull();

        // (c) Positive control just above tolerance (`[0, 6 + 1e-6)`): flattens cleanly without false refusal.
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['host-clip'],
                copies: [
                    {
                        sourceClipId: 'host-clip',
                        targetClipId: 'frag-above-tol-tail',
                        frozenSource: positiveUlpTailSource,
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 6 + 1e-6,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                ],
            })
        ).not.toBeNull();
    });

    it('detects Pass-1 bend-owner inversion from a 1-ULP timeline-beat reorder across three copies', () => {
        // Every copy preserves strict emitted-bend parity (zero dropped or fabricated bends):
        // Copy 0 (clipOrder 0, non-frozen [0, 2)): emits bend at exact beat 0.9500000000000001.
        // Copy 2 (clipOrder 2, frozen [0.9, 2), sourceEntryBeat 0, phaseHeadBeat 0.2, readStartBeat 0.75, bend at 0.7):
        //   emits the carried bend at preBeat = 0.75 + 0.2 = 0.95 and postBeat = 0.9 + (0.75 - 0.7) = 0.9500000000000001 (+1 ULP).
        // Copy 1 (clipOrder 1, non-frozen [0.449999999, 2), loopLength 0.5, midiOffsetBeats 0.5):
        //   otherBends.pre  sorts as [Copy 2 (0.95, clipOrder 2), Copy 0 (0.9500000000000001, clipOrder 0)].
        //   otherBends.post sorts as [Copy 0 (0.9500000000000001, clipOrder 0), Copy 2 (0.9500000000000001, clipOrder 2)].
        //   On Pass 1 (startBeat = 0.949999999, +tol = 0.95), wrapped note tail has ownBendBeat ~0.75:
        //   pre has Copy 2 in force (channel wins), post has neither (0.9500000000000001 > 0.95 -> note wins).
        const ulpShiftCopy2Source = {
            sourceClipId: 'orig-cliporder-ulp-shift',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-ulp-c2', value: -4096, beat: 0.7, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0.2,
            passLengthBeats: 4,
            readStartBeat: 0.75,
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ ...note('n-mid-cliporder', 0.8, 60), duration: 0.5, pitchBend: 2000, channel: 0 }],
                'clip-2': [],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [{ id: 'pb-c0-tie', value: -4096, beat: 0.9 + (0.75 - 0.7), channel: 0 }],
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
                        targetClipId: 'frag-co-0',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 2,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-co-1',
                        fragmentStartBeat: 0.449999999,
                        fragmentEndBeat: 2,
                        midiOffsetBeats: 0.5,
                        loopEnabled: true,
                        loopLength: 0.5,
                    },
                    {
                        sourceClipId: 'clip-2',
                        targetClipId: 'frag-co-2',
                        frozenSource: ulpShiftCopy2Source,
                        fragmentStartBeat: 0.9,
                        fragmentEndBeat: 2,
                    },
                ],
            })
        ).toBeNull();
    });

    it('refuses 1-ULP non-dyadic visibleEndBeat drops, fabrications, and inner-to-closing flips on frozen CCs, closing lifts, and channel bends', () => {
        const dropSpan = {
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0.4,
            passLengthBeats: 4,
            fragmentStartBeat: 0.1,
            fragmentEndBeat: 4 / 3,
        };
        const fabricateSpan = {
            sourceEntryBeat: 0.1,
            sourceEndBeat: 4,
            phaseHeadBeat: 0.2,
            passLengthBeats: 4,
            fragmentStartBeat: 1 / 3,
            fragmentEndBeat: 4 / 3,
        };
        const plainHeldNote = {
            id: 'n-plain-held',
            pitch: 60,
            startBeat: 0.5,
            duration: 1,
            velocity: 100,
            channel: 0,
        };

        // 1a. Dropped channel pitch bend on [0.1, 4/3) with plain held and downstream notes -> null.
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [{ id: 'n-plain-down', pitch: 64, startBeat: 1.5, duration: 0.5, velocity: 100, channel: 0 }],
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
                        targetClipId: 'frag-drop-pb-0',
                        frozenSource: {
                            sourceClipId: 'orig-drop-pb',
                            rows: {
                                notes: { present: true, value: [plainHeldNote] },
                                controlChanges: { present: false, value: [] },
                                pitchBends: {
                                    present: true,
                                    value: [{ id: 'pb-drop', value: -4096, beat: 0.9333333323333332, channel: 0 }],
                                },
                            },
                            sourceEntryBeat: dropSpan.sourceEntryBeat,
                            sourceEndBeat: dropSpan.sourceEndBeat,
                            phaseHeadBeat: dropSpan.phaseHeadBeat,
                            passLengthBeats: dropSpan.passLengthBeats,
                        },
                        fragmentStartBeat: dropSpan.fragmentStartBeat,
                        fragmentEndBeat: dropSpan.fragmentEndBeat,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-drop-pb-1',
                        fragmentStartBeat: 4 / 3,
                        fragmentEndBeat: 3,
                        midiOffsetBeats: 4 / 3,
                    },
                ],
            })
        ).toBeNull();

        // 1b. Fabricated channel pitch bend on [1/3, 4/3) with plain held and downstream notes -> null.
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-fab-pb-0',
                        frozenSource: {
                            sourceClipId: 'orig-fab-pb',
                            rows: {
                                notes: { present: true, value: [plainHeldNote] },
                                controlChanges: { present: false, value: [] },
                                pitchBends: {
                                    present: true,
                                    value: [{ id: 'pb-fab', value: -4096, beat: 1.233333332333333, channel: 0 }],
                                },
                            },
                            sourceEntryBeat: fabricateSpan.sourceEntryBeat,
                            sourceEndBeat: fabricateSpan.sourceEndBeat,
                            phaseHeadBeat: fabricateSpan.phaseHeadBeat,
                            passLengthBeats: fabricateSpan.passLengthBeats,
                        },
                        fragmentStartBeat: fabricateSpan.fragmentStartBeat,
                        fragmentEndBeat: fabricateSpan.fragmentEndBeat,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-fab-pb-1',
                        fragmentStartBeat: 4 / 3,
                        fragmentEndBeat: 3,
                        midiOffsetBeats: 4 / 3,
                    },
                ],
            })
        ).toBeNull();

        // 1c. Bend-only (zero-note) dropped and fabricated pitch bends still refuse via emitted-bend parity.
        midiStore.set({ notesByClipId: { 'host-clip': [] }, ccByClipId: {}, pitchBendByClipId: {} });
        for (const [id, span, beat] of [
            ['drop-pb-noteless', dropSpan, 0.9333333323333332],
            ['fab-pb-noteless', fabricateSpan, 1.233333332333333],
        ] as const) {
            expect(
                prepareMidiClipFanOutState({
                    sourceClipIds: ['host-clip'],
                    copies: [
                        {
                            sourceClipId: 'host-clip',
                            targetClipId: `frag-${id}`,
                            frozenSource: {
                                sourceClipId: `orig-${id}`,
                                rows: {
                                    notes: { present: false, value: [] },
                                    controlChanges: { present: false, value: [] },
                                    pitchBends: {
                                        present: true,
                                        value: [{ id: `pb-${id}`, value: -4096, beat, channel: 0 }],
                                    },
                                },
                                sourceEntryBeat: span.sourceEntryBeat,
                                sourceEndBeat: span.sourceEndBeat,
                                phaseHeadBeat: span.phaseHeadBeat,
                                passLengthBeats: span.passLengthBeats,
                            },
                            fragmentStartBeat: span.fragmentStartBeat,
                            fragmentEndBeat: span.fragmentEndBeat,
                        },
                    ],
                }),
                id
            ).toBeNull();
        }

        // 2a-2e. Control-change and closing-lift 1-ULP drops, fabrications, and inner-to-closing flips -> null.
        const ccCases = [
            {
                id: 'drop-inner-cc',
                span: dropSpan,
                cc: { id: 'cc-drop-inner', controller: 64, value: 127, beat: 0.9333333323333332, channel: 0 },
            },
            {
                id: 'drop-closing-lift',
                span: dropSpan,
                cc: { id: 'cc-drop-lift', controller: 64, value: 0, beat: 0.9333333343333332, channel: 0 },
            },
            {
                id: 'fab-inner-cc',
                span: fabricateSpan,
                cc: { id: 'cc-fab-inner', controller: 64, value: 127, beat: 1.233333332333333, channel: 0 },
            },
            {
                id: 'fab-closing-lift',
                span: fabricateSpan,
                cc: { id: 'cc-fab-lift', controller: 64, value: 0, beat: 1.2333333343333333, channel: 0 },
            },
            {
                id: 'inner-to-closing-flip',
                span: dropSpan,
                cc: { id: 'cc-flip-lift', controller: 64, value: 0, beat: 0.9333333323333332, channel: 0 },
            },
        ];
        midiStore.set({ notesByClipId: { 'host-clip': [] }, ccByClipId: {}, pitchBendByClipId: {} });
        for (const testCase of ccCases) {
            expect(
                prepareMidiClipFanOutState({
                    sourceClipIds: ['host-clip'],
                    copies: [
                        {
                            sourceClipId: 'host-clip',
                            targetClipId: `frag-${testCase.id}`,
                            frozenSource: {
                                sourceClipId: `orig-${testCase.id}`,
                                rows: {
                                    notes: { present: false, value: [] },
                                    controlChanges: { present: true, value: [testCase.cc] },
                                    pitchBends: { present: false, value: [] },
                                },
                                sourceEntryBeat: testCase.span.sourceEntryBeat,
                                sourceEndBeat: testCase.span.sourceEndBeat,
                                phaseHeadBeat: testCase.span.phaseHeadBeat,
                                passLengthBeats: testCase.span.passLengthBeats,
                            },
                            fragmentStartBeat: testCase.span.fragmentStartBeat,
                            fragmentEndBeat: testCase.span.fragmentEndBeat,
                        },
                    ],
                }),
                testCase.id
            ).toBeNull();
        }
    });

    it('detects Repeat-1 carry-swap channel and channelScoped differences and plain-note 1-ULP bend boundary flips', () => {
        // 1. `precedingBendsDiffer` (`left.channel !== right.channel ||`):
        // Copy 0 emits the exact same two bends on Repeat 1 in swapped order (`[pb-a ch0, pb-b ch1]` pre vs
        // `[pb-b ch1, pb-a ch0]` post) with matching beats and recordedBeats within SAME_BEAT_TOLERANCE;
        // Copy 1's ch1 note at 0.4999999989999999 flips ownership on pb-b's 1-ULP recordedBeat shift.
        const makeRepeat1SwapSource = (sourceClipId: string, pbBChannel: number, pbBScoped: boolean) => ({
            sourceClipId,
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [
                        { id: 'pb-a', value: 4096, beat: 0.2, channel: 0, channelScoped: true },
                        {
                            id: 'pb-b',
                            value: -4096,
                            beat: 0.19999999999999996,
                            channel: pbBChannel,
                            channelScoped: pbBScoped,
                        },
                    ],
                },
            },
            sourceEntryBeat: 0.1,
            sourceEndBeat: 0.4,
            phaseHeadBeat: 0.1,
            passLengthBeats: 1,
        });
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [
                    {
                        id: 'n-r1-swap',
                        pitch: 60,
                        startBeat: 0.4999999989999999,
                        duration: 0.2,
                        velocity: 100,
                        pitchBend: 2000,
                        channel: 1,
                    },
                ],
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
                        targetClipId: 'frag-r1-ch-0',
                        frozenSource: makeRepeat1SwapSource('orig-r1-ch', 1, true),
                        fragmentStartBeat: 0.2,
                        fragmentEndBeat: 0.75,
                        loopEnabled: true,
                        loopLength: 0.3,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-r1-ch-1',
                        fragmentStartBeat: 0.5,
                        fragmentEndBeat: 1,
                        midiOffsetBeats: 0.5,
                    },
                ],
            })
        ).toBeNull();

        // 2. `precedingBendsDiffer` (`left.channelScoped !== right.channelScoped ||`):
        // Sibling Repeat-1 carry-swap with both bends on channel 0 (`pb-a` scoped, `pb-b` unscoped).
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-r1-scoped-0',
                        frozenSource: makeRepeat1SwapSource('orig-r1-scoped', 0, false),
                        fragmentStartBeat: 0.2,
                        fragmentEndBeat: 0.75,
                        loopEnabled: true,
                        loopLength: 0.3,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-r1-scoped-1',
                        fragmentStartBeat: 0.5,
                        fragmentEndBeat: 1,
                        midiOffsetBeats: 0.5,
                    },
                ],
            })
        ).toBeNull();

        // 3. Plain note (`ownBendBeat === undefined`) in `repeatHasBendOwnerMismatch` (frozen consumer)
        // and `segmentsFlipBendOwner` (non-frozen consumer) under 1-ULP timeline shift (zero dropped/fabricated bends):
        const ulpShiftProducer = {
            sourceClipId: 'orig-plain-ulp-producer',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb-plain-ulp', value: -4096, beat: 0.7, channel: 0 }],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0.2,
            passLengthBeats: 4,
            readStartBeat: 0.75,
        };
        const plainFrozenConsumer = {
            sourceClipId: 'orig-plain-frozen-consumer',
            rows: {
                notes: {
                    present: true,
                    value: [
                        {
                            id: 'n-plain-frozen',
                            pitch: 60,
                            startBeat: 0.949999999,
                            duration: 0.5,
                            velocity: 100,
                            channel: 0,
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
        };
        midiStore.set({
            notesByClipId: {
                'clip-0': [],
                'clip-1': [
                    {
                        id: 'n-plain-nonfrozen',
                        pitch: 60,
                        startBeat: 0.949999999,
                        duration: 0.5,
                        velocity: 100,
                        channel: 0,
                    },
                ],
                'clip-2': [],
            },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-0': [{ id: 'pb-plain-c0', value: -4096, beat: 0.9 + (0.75 - 0.7), channel: 0 }],
                'clip-1': [],
                'clip-2': [],
            },
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-plain-f0',
                        frozenSource: ulpShiftProducer,
                        fragmentStartBeat: 0.9,
                        fragmentEndBeat: 2,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-plain-f1',
                        frozenSource: plainFrozenConsumer,
                        fragmentStartBeat: 0.5,
                        fragmentEndBeat: 2,
                    },
                ],
            })
        ).toBeNull();
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-0', 'clip-1', 'clip-2'],
                copies: [
                    {
                        sourceClipId: 'clip-0',
                        targetClipId: 'frag-plain-nf0',
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 2,
                    },
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-plain-nf1',
                        fragmentStartBeat: 0.5,
                        fragmentEndBeat: 2,
                        midiOffsetBeats: 0.5,
                    },
                    {
                        sourceClipId: 'clip-2',
                        targetClipId: 'frag-plain-nf2',
                        frozenSource: ulpShiftProducer,
                        fragmentStartBeat: 0.9,
                        fragmentEndBeat: 2,
                    },
                ],
            })
        ).toBeNull();
        // 4. 2-clip (no decoy clip) non-frozen plain-note 1-ULP boundary flip -> null,
        // plus positive control when the note is safely outside the 1-ULP boundary -> non-null.
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-1', 'clip-2'],
                copies: [
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-plain-2clip-nf1',
                        fragmentStartBeat: 0.5,
                        fragmentEndBeat: 2,
                        midiOffsetBeats: 0.5,
                    },
                    {
                        sourceClipId: 'clip-2',
                        targetClipId: 'frag-plain-2clip-nf2',
                        frozenSource: ulpShiftProducer,
                        fragmentStartBeat: 0.9,
                        fragmentEndBeat: 2,
                    },
                ],
            })
        ).toBeNull();
        midiStore.set({
            notesByClipId: {
                'clip-1': [
                    {
                        id: 'n-plain-safe',
                        pitch: 60,
                        startBeat: 1.5,
                        duration: 0.4,
                        velocity: 100,
                        channel: 0,
                    },
                ],
                'clip-2': [],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-1', 'clip-2'],
                copies: [
                    {
                        sourceClipId: 'clip-1',
                        targetClipId: 'frag-plain-2clip-safe1',
                        fragmentStartBeat: 0.5,
                        fragmentEndBeat: 2,
                        midiOffsetBeats: 0.5,
                    },
                    {
                        sourceClipId: 'clip-2',
                        targetClipId: 'frag-plain-2clip-safe2',
                        frozenSource: ulpShiftProducer,
                        fragmentStartBeat: 0.9,
                        fragmentEndBeat: 2,
                    },
                ],
            })
        ).not.toBeNull();
    });

    it('enforces every field and length contract in verifyFrozenControllerAndBendParity and hasFrozenMidiBendOwnerInversion', () => {
        const baseRepeats = [
            {
                absoluteOccurrenceIndex: 0,
                startBeat: 0,
                endBeat: 4,
                passHeadBeat: 0,
                strideBeats: 4,
                loops: false,
                endsFragment: true,
            },
        ];
        const baseCc = { id: 'cc-1', controller: 64, value: 127, beat: 1, channel: 0 };
        const baseCcCh1 = { id: 'cc-1-ch1', controller: 64, value: 127, beat: 1, channel: 1 };
        const baseBend = { id: 'pb-1', value: 4096, beat: 1, channel: 0, channelScoped: false };
        const baseBendScoped = { id: 'pb-1-scoped', value: 4096, beat: 1, channel: 0, channelScoped: true };
        const baseSource = {
            sourceClipId: 'orig-direct-parity',
            rows: {
                notes: { present: false, value: [] },
                controlChanges: {
                    present: true,
                    value: [
                        baseCc,
                        baseCcCh1,
                        { id: 'cc-mod', controller: 1, value: 64, beat: 1, channel: 0 },
                        { id: 'rpn-msb', controller: 101, value: 0, beat: 2, channel: 0 },
                        { id: 'rpn-lsb', controller: 100, value: 0, beat: 2, channel: 0 },
                        { id: 'rpn-data', controller: 6, value: 12, beat: 2, channel: 0 },
                    ],
                },
                pitchBends: {
                    present: true,
                    value: [
                        baseBend,
                        baseBendScoped,
                        { id: 'pb-2', value: -2048, beat: 1, channel: 1, channelScoped: true },
                    ],
                },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        const baseParityInput = {
            source: baseSource,
            fragmentStartBeat: 0,
            fragmentEndBeat: 4,
            clipOrder: 0,
            fragmentStartInSource: 0,
            repeats: baseRepeats,
            materializedNotes: [] as ReturnType<typeof note>[],
            materializedControlChanges: baseSource.rows.controlChanges.value,
            materializedPitchBends: baseSource.rows.pitchBends.value,
        };

        // Positive control: independent CC lanes/channels and distinct pitch-bend channels/scoping commute at the same beat.
        expect(
            verifyFrozenControllerAndBendParity({
                ...baseParityInput,
                materializedControlChanges: [
                    baseCcCh1,
                    { id: 'cc-mod', controller: 1, value: 64, beat: 1, channel: 0 },
                    baseCc,
                    { id: 'rpn-msb', controller: 101, value: 0, beat: 2, channel: 0 },
                    { id: 'rpn-lsb', controller: 100, value: 0, beat: 2, channel: 0 },
                    { id: 'rpn-data', controller: 6, value: 12, beat: 2, channel: 0 },
                ],
                materializedPitchBends: [
                    { id: 'pb-2', value: -2048, beat: 1, channel: 1, channelScoped: true },
                    baseBendScoped,
                    baseBend,
                ],
            })
        ).not.toBeNull();

        // Invalid fragment span (`!pre`) returns null.
        expect(
            verifyFrozenControllerAndBendParity({
                ...baseParityInput,
                fragmentStartBeat: 4,
                fragmentEndBeat: 4,
            })
        ).toBeNull();

        // Each controller field mismatch (channel, controller/RPN order, value, beat > tol) returns null.
        const replaceFirstCc = (override: Partial<typeof baseCc>) => [
            { ...baseCc, ...override },
            ...baseSource.rows.controlChanges.value.slice(1),
        ];
        expect(
            verifyFrozenControllerAndBendParity({
                ...baseParityInput,
                materializedControlChanges: replaceFirstCc({ channel: 1 }),
            })
        ).toBeNull();
        expect(
            verifyFrozenControllerAndBendParity({
                ...baseParityInput,
                materializedControlChanges: replaceFirstCc({ controller: 7 }),
            })
        ).toBeNull();
        expect(
            verifyFrozenControllerAndBendParity({
                ...baseParityInput,
                materializedControlChanges: [
                    baseCc,
                    baseCcCh1,
                    { id: 'cc-mod', controller: 1, value: 64, beat: 1, channel: 0 },
                    { id: 'rpn-lsb', controller: 100, value: 0, beat: 2, channel: 0 },
                    { id: 'rpn-msb', controller: 101, value: 0, beat: 2, channel: 0 },
                    { id: 'rpn-data', controller: 6, value: 12, beat: 2, channel: 0 },
                ],
            })
        ).toBeNull();
        expect(
            verifyFrozenControllerAndBendParity({
                ...baseParityInput,
                materializedControlChanges: replaceFirstCc({ value: 64 }),
            })
        ).toBeNull();
        expect(
            verifyFrozenControllerAndBendParity({
                ...baseParityInput,
                materializedControlChanges: replaceFirstCc({ beat: 1.01 }),
            })
        ).toBeNull();

        // Each pitch-bend field mismatch (channel, channelScoped, value, beat > tol) returns null on a single-bend source.
        const singleBendSource = {
            ...baseSource,
            rows: {
                ...baseSource.rows,
                controlChanges: { present: false, value: [] },
                pitchBends: { present: true, value: [baseBend] },
            },
        };
        const singleBendInput = {
            ...baseParityInput,
            source: singleBendSource,
            materializedControlChanges: [],
        };
        expect(
            verifyFrozenControllerAndBendParity({
                ...singleBendInput,
                materializedPitchBends: [{ ...baseBend, channel: 2 }],
            })
        ).toBeNull();
        expect(
            verifyFrozenControllerAndBendParity({
                ...singleBendInput,
                materializedPitchBends: [{ ...baseBend, channelScoped: true }],
            })
        ).toBeNull();
        expect(
            verifyFrozenControllerAndBendParity({
                ...singleBendInput,
                materializedPitchBends: [{ ...baseBend, value: 2048 }],
            })
        ).toBeNull();
        expect(
            verifyFrozenControllerAndBendParity({
                ...singleBendInput,
                materializedPitchBends: [{ ...baseBend, beat: 1.01 }],
            })
        ).toBeNull();

        // Same-beat, same-(channel, channelScoped) pitch bends with distinct values are order-sensitive (last-write-wins).
        const sameLaneOrderSource = {
            ...baseSource,
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: {
                    present: true,
                    value: [
                        { id: 'pb-first', value: 4096, beat: 1, channel: 0, channelScoped: false },
                        { id: 'pb-second', value: -4096, beat: 1, channel: 0, channelScoped: false },
                    ],
                },
            },
        };
        expect(
            verifyFrozenControllerAndBendParity({
                ...baseParityInput,
                source: sameLaneOrderSource,
                materializedControlChanges: [],
                materializedPitchBends: [
                    { id: 'pb-second', value: -4096, beat: 1, channel: 0, channelScoped: false },
                    { id: 'pb-first', value: 4096, beat: 1, channel: 0, channelScoped: false },
                ],
            })
        ).toBeNull();

        // Empty-source materialized-length guards (empty-all positive control + fabricated note/CC/bend refusals).
        const emptyParitySource = {
            ...baseSource,
            rows: {
                notes: { present: false, value: [] },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
        };
        const emptyParityInput = {
            ...baseParityInput,
            source: emptyParitySource,
            materializedNotes: [],
            materializedControlChanges: [],
            materializedPitchBends: [],
        };
        expect(verifyFrozenControllerAndBendParity(emptyParityInput)).toEqual([]);
        expect(
            verifyFrozenControllerAndBendParity({
                ...emptyParityInput,
                materializedNotes: [note('n-fab-empty', 1, 60)],
            })
        ).toBeNull();
        expect(
            verifyFrozenControllerAndBendParity({
                ...emptyParityInput,
                materializedControlChanges: [baseCc],
            })
        ).toBeNull();
        expect(
            verifyFrozenControllerAndBendParity({
                ...emptyParityInput,
                materializedPitchBends: [baseBend],
            })
        ).toBeNull();

        // Note-segment parity unit checks: commuting same-beat chord order + wrapped same-id segments pass,
        // while isolated id, startBeat (> tol), and duration (> tol) mismatches return null.
        const nWrap = { id: 'n-wrap', pitch: 60, startBeat: 1.5, duration: 1, velocity: 100 };
        const nInner = { id: 'n-inner', pitch: 64, startBeat: 0.5, duration: 0.5, velocity: 100 };
        const nChord = { id: 'n-chord', pitch: 67, startBeat: 0.5, duration: 0.5, velocity: 100 };
        const loopedNoteRepeats = [
            {
                absoluteOccurrenceIndex: 0,
                startBeat: 0,
                endBeat: 2,
                passHeadBeat: 0,
                strideBeats: 2,
                loops: true,
                endsFragment: true,
            },
        ];
        const noteParitySource = {
            ...emptyParitySource,
            sourceEndBeat: 2,
            passLengthBeats: 2,
            rows: {
                notes: { present: true, value: [nWrap, nInner, nChord] },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
        };
        const noteParityInput = {
            ...emptyParityInput,
            source: noteParitySource,
            fragmentEndBeat: 2,
            loopEnabled: true,
            loopLength: 2,
            repeats: loopedNoteRepeats,
        };
        expect(
            verifyFrozenControllerAndBendParity({
                ...noteParityInput,
                materializedNotes: [nChord, nInner, nWrap],
            })
        ).not.toBeNull();
        const singleNoteSource = {
            ...emptyParitySource,
            rows: {
                notes: { present: true, value: [nInner] },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
        };
        const singleNoteInput = {
            ...emptyParityInput,
            source: singleNoteSource,
        };
        expect(
            verifyFrozenControllerAndBendParity({
                ...singleNoteInput,
                materializedNotes: [{ ...nInner, id: 'n-other' }],
            })
        ).toBeNull();
        expect(
            verifyFrozenControllerAndBendParity({
                ...singleNoteInput,
                materializedNotes: [{ ...nInner, startBeat: 0.6 }],
            })
        ).toBeNull();
        expect(
            verifyFrozenControllerAndBendParity({
                ...singleNoteInput,
                materializedNotes: [{ ...nInner, duration: 0.6 }],
            })
        ).toBeNull();

        // Direct `hasFrozenMidiBendOwnerInversion` checks for defense-in-depth guards:
        // (a) `precedingBendsDiffer` length mismatch + `findLatestOverlappingExternalBendBeat` `...postBends`:
        const bend0 = { beat: 0.1, recordedBeat: 0.1, channel: 0, channelScoped: false, clipOrder: 0 };
        const bend28 = { beat: 2.8, recordedBeat: 2.8, channel: 0, channelScoped: false, clipOrder: 0 };
        expect(
            hasFrozenMidiBendOwnerInversion({
                kind: 'clip',
                clipOrder: 1,
                clipId: 'direct-clip-post-flip',
                startBeat: 0,
                endBeat: 4,
                midiOffsetBeats: 0,
                loopEnabled: true,
                loopLength: 1,
                notes: [{ id: 'n-loop', pitch: 60, startBeat: 0.6, duration: 0.2, velocity: 100, channel: 0 }],
                pitchBends: [],
                prePrecedingPitchBends: [],
                postPrecedingPitchBends: [bend28],
            })
        ).toBe(true);
        // Same-prefix longer `postPrecedingPitchBends` with wrapped note flipping on Pass 3 (`startBeat = 3.0`, `ownBendBeat = 2.6 < 2.8`):
        expect(
            hasFrozenMidiBendOwnerInversion({
                kind: 'clip',
                clipOrder: 1,
                clipId: 'direct-clip-prefix',
                startBeat: 0,
                endBeat: 4,
                midiOffsetBeats: 0,
                loopEnabled: true,
                loopLength: 1,
                notes: [
                    {
                        id: 'n-loop-pb',
                        pitch: 60,
                        startBeat: 0.6,
                        duration: 0.6,
                        velocity: 100,
                        pitchBend: 2000,
                        channel: 0,
                    },
                ],
                pitchBends: [],
                prePrecedingPitchBends: [bend0],
                postPrecedingPitchBends: [bend0, bend28],
            })
        ).toBe(true);
        // (b) `findLatestOverlappingExternalBendBeat` (`&& (latest === undefined || bend.beat > latest)`):
        expect(
            hasFrozenMidiBendOwnerInversion({
                kind: 'clip',
                clipOrder: 1,
                clipId: 'direct-clip-max',
                startBeat: 0,
                endBeat: 4,
                midiOffsetBeats: 0,
                loopEnabled: true,
                loopLength: 1,
                notes: [
                    {
                        id: 'n-loop-max',
                        pitch: 60,
                        startBeat: 0.6,
                        duration: 0.6,
                        velocity: 100,
                        pitchBend: 2000,
                        channel: 0,
                    },
                ],
                pitchBends: [],
                prePrecedingPitchBends: [bend28],
                postPrecedingPitchBends: [bend0],
            })
        ).toBe(true);
        // (c) `hasAnyFrozenBendInput` (`|| input.postPrecedingPitchBends.length > 0`) with plain note:
        const plainSource = {
            sourceClipId: 'orig-direct-frozen-plain',
            rows: {
                notes: {
                    present: true,
                    value: [{ id: 'n-f-plain', pitch: 60, startBeat: 3, duration: 0.5, velocity: 100, channel: 0 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
        };
        expect(
            hasFrozenMidiBendOwnerInversion({
                kind: 'frozen',
                clipOrder: 1,
                source: plainSource,
                fragment: { startBeat: 0, endBeat: 4 },
                fragmentStartInSource: 0,
                repeats: baseRepeats,
                nextNotes: plainSource.rows.notes.value,
                nextPitchBends: [],
                prePrecedingPitchBends: [],
                postPrecedingPitchBends: [bend28],
            })
        ).toBe(true);
        // `repeatHasBendOwnerMismatch` (`origSegments.length !== nextSegments.length`):
        // strictly more sounding segments in `nextNotes` matching the `origSegments` prefix must return `true`.
        expect(
            hasFrozenMidiBendOwnerInversion({
                kind: 'frozen',
                clipOrder: 1,
                source: plainSource,
                fragment: { startBeat: 0, endBeat: 4 },
                fragmentStartInSource: 0,
                repeats: baseRepeats,
                nextNotes: [
                    ...plainSource.rows.notes.value,
                    { id: 'n-f-zextra', pitch: 64, startBeat: 3.5, duration: 0.25, velocity: 100, channel: 0 },
                ],
                nextPitchBends: [],
                prePrecedingPitchBends: [bend0],
                postPrecedingPitchBends: [bend0],
            })
        ).toBe(true);

        // (d) Isolated single-field witnesses for every clause in `precedingBendsDiffer`:
        // channel, channelScoped, clipOrder, exact beat, and exact recordedBeat.
        expect(
            hasFrozenMidiBendOwnerInversion({
                kind: 'clip',
                clipOrder: 1,
                clipId: 'direct-pbd-channel',
                startBeat: 0,
                endBeat: 2,
                midiOffsetBeats: 0,
                loopEnabled: false,
                notes: [{ id: 'n-ch1', pitch: 60, startBeat: 1.5, duration: 0.2, velocity: 100, channel: 1 }],
                pitchBends: [],
                prePrecedingPitchBends: [{ beat: 1, recordedBeat: 1, channel: 0, channelScoped: true, clipOrder: 0 }],
                postPrecedingPitchBends: [{ beat: 1, recordedBeat: 1, channel: 1, channelScoped: true, clipOrder: 0 }],
            })
        ).toBe(true);
        expect(
            hasFrozenMidiBendOwnerInversion({
                kind: 'clip',
                clipOrder: 1,
                clipId: 'direct-pbd-scoped',
                startBeat: 0,
                endBeat: 2,
                midiOffsetBeats: 0,
                loopEnabled: false,
                notes: [{ id: 'n-ch1', pitch: 60, startBeat: 1.5, duration: 0.2, velocity: 100, channel: 1 }],
                pitchBends: [],
                prePrecedingPitchBends: [{ beat: 1, recordedBeat: 1, channel: 0, channelScoped: true, clipOrder: 0 }],
                postPrecedingPitchBends: [{ beat: 1, recordedBeat: 1, channel: 0, channelScoped: false, clipOrder: 0 }],
            })
        ).toBe(true);
        expect(
            hasFrozenMidiBendOwnerInversion({
                kind: 'clip',
                clipOrder: 1,
                clipId: 'direct-pbd-cliporder',
                startBeat: 1,
                endBeat: 2,
                midiOffsetBeats: 1,
                loopEnabled: false,
                notes: [
                    {
                        id: 'n-cross',
                        pitch: 60,
                        startBeat: 0.5,
                        duration: 1,
                        velocity: 100,
                        pitchBend: 2000,
                        channel: 0,
                    },
                ],
                pitchBends: [{ id: 'pb-own-carry', value: 1024, beat: 0, channel: 0 }],
                prePrecedingPitchBends: [{ beat: 1, recordedBeat: 1, channel: 0, channelScoped: false, clipOrder: 0 }],
                postPrecedingPitchBends: [{ beat: 1, recordedBeat: 1, channel: 0, channelScoped: false, clipOrder: 2 }],
            })
        ).toBe(true);
        // Matching-clipOrder positive control alongside `direct-pbd-cliporder`.
        expect(
            hasFrozenMidiBendOwnerInversion({
                kind: 'clip',
                clipOrder: 1,
                clipId: 'direct-pbd-cliporder-same',
                startBeat: 1,
                endBeat: 2,
                midiOffsetBeats: 1,
                loopEnabled: false,
                notes: [
                    {
                        id: 'n-cross',
                        pitch: 60,
                        startBeat: 0.5,
                        duration: 1,
                        velocity: 100,
                        pitchBend: 2000,
                        channel: 0,
                    },
                ],
                pitchBends: [{ id: 'pb-own-carry', value: 1024, beat: 0, channel: 0 }],
                prePrecedingPitchBends: [{ beat: 1, recordedBeat: 1, channel: 0, channelScoped: false, clipOrder: 0 }],
                postPrecedingPitchBends: [{ beat: 1, recordedBeat: 1, channel: 0, channelScoped: false, clipOrder: 0 }],
            })
        ).toBe(false);
        expect(
            hasFrozenMidiBendOwnerInversion({
                kind: 'clip',
                clipOrder: 1,
                clipId: 'direct-pbd-beat',
                startBeat: 0.5,
                endBeat: 2,
                midiOffsetBeats: 0.5,
                loopEnabled: false,
                notes: [
                    {
                        id: 'n-ulp-beat',
                        pitch: 60,
                        startBeat: 0.9999999989999999,
                        duration: 0.2,
                        velocity: 100,
                        channel: 0,
                    },
                ],
                pitchBends: [],
                prePrecedingPitchBends: [
                    { beat: 0.9999999999999999, recordedBeat: 1, channel: 0, channelScoped: false, clipOrder: 0 },
                ],
                postPrecedingPitchBends: [{ beat: 1, recordedBeat: 1, channel: 0, channelScoped: false, clipOrder: 0 }],
            })
        ).toBe(true);
        expect(
            hasFrozenMidiBendOwnerInversion({
                kind: 'clip',
                clipOrder: 1,
                clipId: 'direct-pbd-recorded',
                startBeat: 1,
                endBeat: 2,
                midiOffsetBeats: 1,
                loopEnabled: false,
                notes: [
                    {
                        id: 'n-cross-rec',
                        pitch: 60,
                        startBeat: 0.5,
                        duration: 1,
                        velocity: 100,
                        pitchBend: 2000,
                        channel: 0,
                    },
                ],
                pitchBends: [],
                prePrecedingPitchBends: [
                    { beat: 1, recordedBeat: 0.2, channel: 0, channelScoped: false, clipOrder: 0 },
                ],
                postPrecedingPitchBends: [{ beat: 1, recordedBeat: 1, channel: 0, channelScoped: false, clipOrder: 0 }],
            })
        ).toBe(true);
    });

    it('refuses non-dyadic 1-ULP looped note fabrication/drop across all repeats, accepts unsorted source CCs, and deep-clones nested note expressions', () => {
        // 1a. Finding 1 Input A (0-bend, 1-repeat triplet loop-end):
        // Both pre-flatten (sub-noise sliver filter) and post-flatten (isBeatInClipLoopWindow ceiling) emit [] -> lossless flatten.
        midiStore.set({ notesByClipId: { 'clip-src': [] }, ccByClipId: {}, pitchBendByClipId: {} });
        const tripletLoopEndSource = {
            sourceClipId: 'clip-src',
            sourceEntryBeat: 1 / 3,
            sourceEndBeat: 1,
            phaseHeadBeat: 2 / 3,
            passLengthBeats: 1,
            rows: {
                notes: {
                    present: true,
                    value: [{ id: 'n1', pitch: 60, velocity: 100, startBeat: 4 / 3, duration: 0.25 }],
                },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
        };
        const tripletLoopEndPre = projectFrozenMidiTakeWindow({
            source: tripletLoopEndSource,
            fragment: { startBeat: 4 / 3, endBeat: 5 / 3, loopEnabled: true, loopLength: 1 / 3 },
            absoluteOccurrenceIndex: 0,
            fromBeat: 4 / 3,
            toBeat: 5 / 3,
        });
        expect(tripletLoopEndPre?.notes).toEqual([]);
        const tripletLoopEndPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['clip-src'],
            copies: [
                {
                    sourceClipId: 'clip-src',
                    targetClipId: 'frag-triplet-fab',
                    frozenSource: tripletLoopEndSource,
                    fragmentStartBeat: 4 / 3,
                    fragmentEndBeat: 5 / 3,
                    loopEnabled: true,
                    loopLength: 1 / 3,
                },
            ],
        });
        expect(tripletLoopEndPlan).not.toBeNull();
        const tripletLoopEndNotes = tripletLoopEndPlan!.next.clips.find((c) => c.clipId === 'frag-triplet-fab')!.data
            .notes.value;
        expect(
            projectMidiClipPlayback({
                notes: tripletLoopEndNotes,
                controlChanges: [],
                clip: {
                    id: 'frag-triplet-fab',
                    startBeat: 4 / 3,
                    endBeat: 5 / 3,
                    midiOffsetBeats: 1,
                    loopEnabled: true,
                    loopLength: 1 / 3,
                },
            }).notes
        ).toEqual([]);

        // 1b. Finding 1 Input B (multi-repeat k = 5 drop WITH pitch bend present):
        // Repeat 5 ([2.2, 2.5)) emits a ~0.1-beat note pre-flatten that post-flatten drops -> must refuse (`null`).
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-src'],
                copies: [
                    {
                        sourceClipId: 'clip-src',
                        targetClipId: 'frag-k5-drop',
                        frozenSource: {
                            sourceClipId: 'clip-src',
                            sourceEntryBeat: 0.3,
                            sourceEndBeat: 1.5,
                            phaseHeadBeat: 0.1,
                            passLengthBeats: 1.2,
                            rows: {
                                notes: {
                                    present: true,
                                    value: [{ id: 'n1', pitch: 60, velocity: 100, startBeat: 1.2, duration: 0.1 }],
                                },
                                controlChanges: { present: false, value: [] },
                                pitchBends: {
                                    present: true,
                                    value: [{ id: 'pb1', beat: 1, value: 1024, channel: 0 }],
                                },
                            },
                        },
                        fragmentStartBeat: 0.7,
                        fragmentEndBeat: 2.5,
                        loopEnabled: true,
                        loopLength: 0.3,
                    },
                ],
            })
        ).toBeNull();

        // 1c. Positive control: normal looped frozen take with matching notes across 6 repeats succeeds,
        // and out-of-order same-channel, same-controller CCs in source (beat 2 listed before beat 1) succeed.
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-src'],
                copies: [
                    {
                        sourceClipId: 'clip-src',
                        targetClipId: 'frag-loop-ok',
                        frozenSource: {
                            sourceClipId: 'clip-src',
                            sourceEntryBeat: 0,
                            sourceEndBeat: 4,
                            phaseHeadBeat: 0,
                            passLengthBeats: 4,
                            rows: {
                                notes: {
                                    present: true,
                                    value: [{ id: 'n-ok', pitch: 60, velocity: 100, startBeat: 0.25, duration: 0.25 }],
                                },
                                controlChanges: {
                                    present: true,
                                    value: [
                                        { id: 'cc-late', controller: 64, value: 0, beat: 0.75, channel: 0 },
                                        { id: 'cc-early', controller: 64, value: 127, beat: 0.25, channel: 0 },
                                    ],
                                },
                                pitchBends: { present: false, value: [] },
                            },
                        },
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 6,
                        loopEnabled: true,
                        loopLength: 1,
                    },
                ],
            })
        ).not.toBeNull();

        // 2. `duplicateNote` (`structuredClone(note)`): mutating nested expression curves on one target copy
        // leaves live source, `previous` snapshot, `frozenSource.rows.notes.value`, and sibling copy untouched.
        const liveExprNote = {
            id: 'n-live-expr',
            pitch: 60,
            startBeat: 0.5,
            duration: 1,
            velocity: 100,
            expression: {
                pitchBend: [{ offsetBeats: 0.25, value: 1000 }],
                pressure: [{ offsetBeats: 0.25, value: 80 }],
                slide: [{ offsetBeats: 0.25, value: 64 }],
            },
        };
        midiStore.set({
            notesByClipId: { 'clip-live': [liveExprNote] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const livePlan = prepareMidiClipFanOutState({
            sourceClipIds: ['clip-live'],
            copies: [
                { sourceClipId: 'clip-live', targetClipId: 'frag-live-a' },
                { sourceClipId: 'clip-live', targetClipId: 'frag-live-b' },
            ],
        });
        expect(livePlan).not.toBeNull();
        const liveCopyA = livePlan!.next.clips.find((c) => c.clipId === 'frag-live-a')!.data.notes.value[0]!;
        const liveCopyB = livePlan!.next.clips.find((c) => c.clipId === 'frag-live-b')!.data.notes.value[0]!;
        const livePrev = livePlan!.previous.clips.find((c) => c.clipId === 'clip-live')!.data.notes.value[0]!;
        Object.assign(liveCopyA.expression!.pitchBend![0]!, { value: -9999 });
        liveCopyA.expression!.pressure!.push({ offsetBeats: 0.5, value: 120 });
        Object.assign(liveCopyA.expression!.slide![0]!, { value: 0 });
        expect(liveExprNote.expression.pitchBend[0]!.value).toBe(1000);
        expect(liveExprNote.expression.pressure).toHaveLength(1);
        expect(liveExprNote.expression.slide[0]!.value).toBe(64);
        expect(livePrev.expression!.pitchBend![0]!.value).toBe(1000);
        expect(liveCopyB.expression!.pitchBend![0]!.value).toBe(1000);
        expect(liveCopyB.expression!.pressure).toHaveLength(1);
        expect(liveCopyB.expression!.slide![0]!.value).toBe(64);

        const frozenExprNote = {
            id: 'n-frozen-expr',
            pitch: 64,
            startBeat: 0.5,
            duration: 1,
            velocity: 100,
            expression: {
                pitchBend: [{ offsetBeats: 0.25, value: 1500 }],
                pressure: [{ offsetBeats: 0.25, value: 90 }],
                slide: [{ offsetBeats: 0.25, value: 70 }],
            },
        };
        const frozenExprSource = {
            sourceClipId: 'orig-expr',
            sourceEntryBeat: 0,
            sourceEndBeat: 4,
            phaseHeadBeat: 0,
            passLengthBeats: 4,
            rows: {
                notes: { present: true, value: [frozenExprNote] },
                controlChanges: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
            },
        };
        midiStore.set({ notesByClipId: { 'clip-frozen': [] }, ccByClipId: {}, pitchBendByClipId: {} });
        const frozenPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['clip-frozen'],
            copies: [
                {
                    sourceClipId: 'clip-frozen',
                    targetClipId: 'frag-frz-a',
                    frozenSource: frozenExprSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 2,
                },
                {
                    sourceClipId: 'clip-frozen',
                    targetClipId: 'frag-frz-b',
                    frozenSource: frozenExprSource,
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 2,
                },
            ],
        });
        expect(frozenPlan).not.toBeNull();
        const frozenCopyA = frozenPlan!.next.clips.find((c) => c.clipId === 'frag-frz-a')!.data.notes.value[0]!;
        const frozenCopyB = frozenPlan!.next.clips.find((c) => c.clipId === 'frag-frz-b')!.data.notes.value[0]!;
        Object.assign(frozenCopyA.expression!.pitchBend![0]!, { value: -8888 });
        frozenCopyA.expression!.pressure!.push({ offsetBeats: 0.5, value: 127 });
        Object.assign(frozenCopyA.expression!.slide![0]!, { value: 1 });
        expect(frozenExprSource.rows.notes.value[0]!.expression.pitchBend[0]!.value).toBe(1500);
        expect(frozenExprSource.rows.notes.value[0]!.expression.pressure).toHaveLength(1);
        expect(frozenExprSource.rows.notes.value[0]!.expression.slide[0]!.value).toBe(70);
        expect(frozenCopyB.expression!.pitchBend![0]!.value).toBe(1500);
        expect(frozenCopyB.expression!.pressure).toHaveLength(1);
        expect(frozenCopyB.expression!.slide![0]!.value).toBe(70);
    });

    it('checks dropped trailing repeats for note and bend-owner parity and guards closing-line endBeat and non-empty span', () => {
        // 1. Sub-noise trailing overshoot on [0.3, 0.9), loopLength 0.3 drops the 1.11e-16 Repeat 2:
        // both pre-flatten and post-flatten emit only 2 notes (0.3, 0.6) with no phantom 3rd note -> lossless.
        midiStore.set({ notesByClipId: { 'clip-src': [] }, ccByClipId: {}, pitchBendByClipId: {} });
        const trailingExactPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['clip-src'],
            copies: [
                {
                    sourceClipId: 'clip-src',
                    targetClipId: 'frag-trailing-phantom',
                    frozenSource: {
                        sourceClipId: 'clip-src',
                        sourceEntryBeat: 0.2,
                        sourceEndBeat: 0.5,
                        phaseHeadBeat: 0.5,
                        passLengthBeats: 0.3,
                        rows: {
                            notes: {
                                present: true,
                                value: [{ id: 'n1', pitch: 60, startBeat: 0, duration: 0.1, velocity: 100 }],
                            },
                            controlChanges: { present: false, value: [] },
                            pitchBends: { present: false, value: [] },
                        },
                    },
                    fragmentStartBeat: 0.3,
                    fragmentEndBeat: 0.9,
                    loopEnabled: true,
                    loopLength: 0.3,
                },
            ],
        });
        expect(trailingExactPlan).not.toBeNull();
        const trailingExactData = trailingExactPlan!.next.clips.find((c) => c.clipId === 'frag-trailing-phantom')!.data;
        expect(trailingExactData.notes.value.map((n) => [n.pitch, n.startBeat, n.duration])).toEqual([[60, 0, 0.1]]);
        expect(trailingExactData.controlChanges.value).toEqual([]);
        const trailingExactPlayback = projectMidiClipPlayback({
            notes: trailingExactData.notes.value,
            controlChanges: [],
            clip: {
                id: 'frag-trailing-phantom',
                startBeat: 0.3,
                endBeat: 0.9,
                midiOffsetBeats: 0,
                loopEnabled: true,
                loopLength: 0.3,
            },
        });
        expect(trailingExactPlayback.notes.map((n) => n.startBeat)).toEqual([0.3, 0.6]);

        // 2. Finding 1 Input 2 (bend-owner inversion on sub-tolerance dropped trailing repeat):
        // Clip A [0, 4 + 5e-10), loopLength 4 has Repeat 1 [4, 4 + 5e-10) in droppedTrailingRepeats.
        // Overlapping Clip B [2, 4) holds bend at 3.5: pre-flatten has recordedOwnBendBeat = 3 < 3.5 (channel wins),
        // post-flatten has ownBendBeat = 4 > 3.5 (note wins) -> must refuse (`null`).
        midiStore.set({
            notesByClipId: { 'clip-a': [], 'clip-b': [] },
            ccByClipId: {},
            pitchBendByClipId: {
                'clip-b': [{ id: 'pb', beat: 3.5, value: -4096, channel: 0 }],
            },
        });
        expect(
            prepareMidiClipFanOutState({
                sourceClipIds: ['clip-a', 'clip-b'],
                copies: [
                    {
                        sourceClipId: 'clip-a',
                        targetClipId: 'frag-trailing-a',
                        frozenSource: {
                            sourceClipId: 'clip-a',
                            sourceEntryBeat: 0,
                            sourceEndBeat: 4,
                            phaseHeadBeat: 0,
                            passLengthBeats: 4,
                            readStartBeat: 0,
                            rows: {
                                notes: {
                                    present: true,
                                    value: [
                                        {
                                            id: 'n1',
                                            pitch: 60,
                                            startBeat: -1,
                                            duration: 2,
                                            velocity: 100,
                                            pitchBend: 1000,
                                            channel: 0,
                                        },
                                    ],
                                },
                                controlChanges: { present: false, value: [] },
                                pitchBends: { present: false, value: [] },
                            },
                        },
                        fragmentStartBeat: 0,
                        fragmentEndBeat: 4 + 5e-10,
                        loopEnabled: true,
                        loopLength: 4,
                    },
                    {
                        sourceClipId: 'clip-b',
                        targetClipId: 'frag-trailing-b',
                        fragmentStartBeat: 2,
                        fragmentEndBeat: 4,
                        midiOffsetBeats: 2,
                    },
                ],
            })
        ).toBeNull();

        // 3. Finding 2 (`resolvePreFlattenClosingLine`: `lastRepeat.endsFragment`):
        // Repeat 2 [1.2, 1.2 + 5e-10) (> 4e-11, <= 1e-9) is dropped; Repeat 1 ends at 1.2 and does not end the fragment,
        // while `lastVisibleEnd + beatOffset === 101.2 + (-100)` is within SAME_BEAT_TOLERANCE of fragmentEndBeat. Must strip lift and succeed.
        midiStore.set({ notesByClipId: { 'clip-src': [] }, ccByClipId: {}, pitchBendByClipId: {} });
        const endBeatPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['clip-src'],
            copies: [
                {
                    sourceClipId: 'clip-src',
                    targetClipId: 'frag-closing-endbeat',
                    frozenSource: {
                        sourceClipId: 'clip-src',
                        sourceEntryBeat: 100.6,
                        sourceEndBeat: 101.2,
                        phaseHeadBeat: 0,
                        passLengthBeats: 1,
                        readEndBeat: 101.2,
                        rows: {
                            notes: { present: false, value: [] },
                            controlChanges: {
                                present: true,
                                value: [{ id: 'cc-lift', controller: 64, value: 0, beat: 101.2, channel: 0 }],
                            },
                            pitchBends: { present: false, value: [] },
                        },
                    },
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 1.2 + 5e-10,
                    loopEnabled: true,
                    loopLength: 0.6,
                },
            ],
        });
        expect(endBeatPlan).not.toBeNull();
        const endBeatCcs = endBeatPlan!.next.clips.find((c) => c.clipId === 'frag-closing-endbeat')!.data.controlChanges
            .value;
        expect(
            projectClipControllerEvents({
                controlChanges: endBeatCcs,
                clip: {
                    startBeat: 0,
                    endBeat: 1.2 + 5e-10,
                    midiOffsetBeats: 100.6,
                    loopEnabled: true,
                    loopLength: 0.6,
                },
                fromBeat: 0,
                toBeat: 1.2 + 5e-10,
            })
        ).toEqual([]);

        // 4. Finding 3 (`resolvePreFlattenClosingLine`: `lastVisibleStart < lastVisibleEnd &&`):
        // Repeat 1 [4, 5) has lastVisibleStart = 1 === lastVisibleEnd = 1 while `1 + 4 === 5 === fragmentEndBeat`.
        // Must strip lift and succeed with empty emitted controls.
        const emptySpanPlan = prepareMidiClipFanOutState({
            sourceClipIds: ['clip-src'],
            copies: [
                {
                    sourceClipId: 'clip-src',
                    targetClipId: 'frag-closing-emptyspan',
                    frozenSource: {
                        sourceClipId: 'clip-src',
                        sourceEntryBeat: 0,
                        sourceEndBeat: 4,
                        phaseHeadBeat: 0,
                        passLengthBeats: 4,
                        readStartBeat: 1,
                        readEndBeat: 1 + 1.5e-9,
                        rows: {
                            notes: { present: false, value: [] },
                            controlChanges: {
                                present: true,
                                value: [{ id: 'cc-lift', controller: 64, value: 0, beat: 1 + 0.7e-9, channel: 0 }],
                            },
                            pitchBends: { present: false, value: [] },
                        },
                    },
                    fragmentStartBeat: 0,
                    fragmentEndBeat: 5,
                    loopEnabled: true,
                    loopLength: 4,
                },
            ],
        });
        expect(emptySpanPlan).not.toBeNull();
        const emptySpanCcs = emptySpanPlan!.next.clips.find((c) => c.clipId === 'frag-closing-emptyspan')!.data
            .controlChanges.value;
        expect(
            projectClipControllerEvents({
                controlChanges: emptySpanCcs,
                clip: {
                    startBeat: 0,
                    endBeat: 5,
                    midiOffsetBeats: 0,
                    loopEnabled: true,
                    loopLength: 4,
                },
                fromBeat: 0,
                toBeat: 5,
            })
        ).toEqual([]);
    });
});
