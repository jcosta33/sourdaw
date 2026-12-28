import { describe, expect, it } from 'vitest';

import { type HandlerSessionActionEntry } from '#/utils/handlerContract';

import {
    isRestoreClipLoopLengthPayload,
    isRestoreClipLoopPayload,
    isSetClipLoopLengthSessionEntry,
    isSetClipLoopSessionEntry,
} from '../isClipLoopSessionEntry';
import { isCrossfadeClipsSessionEntry, isRestoreCrossfadeClipsPayload } from '../isCrossfadeClipsSessionEntry';
import { isGlueClipsSessionEntry, isRestoreClipGlueStatePayload } from '../isGlueClipsSessionEntry';

function asEntry(entry: unknown): HandlerSessionActionEntry {
    return entry as HandlerSessionActionEntry;
}

function makeClip(id: string, startBeat: number, endBeat: number, name: string, trackId = 't1') {
    return {
        id,
        trackId,
        name,
        startBeat,
        endBeat,
        type: 'midi' as const,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ffffff',
        locked: false,
        muted: false,
    };
}

function makeEmptyMidiData() {
    return {
        notes: { present: false, value: [] },
        controlChanges: { present: false, value: [] },
        pitchBends: { present: false, value: [] },
    };
}

function makeLane(id: string, clipId: string, beat: number, value: number, trackId = 't1') {
    return {
        id,
        trackId,
        clipId,
        parameterId: 'gain',
        parameterName: 'Gain',
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: 0,
        maxValue: 2,
        points: [{ id: `pt-${id}`, beat, value, curve: 'linear' as const, tension: 0 }],
        objects: [{ id: `obj-${id}`, laneId: id, startBeat: beat, endBeat: beat + 1, points: [], name: `Obj ${id}` }],
    };
}

function makeRichGlueFixture() {
    const c1 = makeClip('c1', 0, 4, 'A');
    const c2 = makeClip('c2', 4, 8, 'B');
    const glued = makeClip('g1', 0, 8, 'A (glued)');
    const note1 = { id: 'n1', pitch: 60, startBeat: 0, duration: 1, velocity: 100, channel: 0 };
    const envBefore = { clipId: 'c1', enabled: true, points: [{ id: 'ge-1', beatOffset: 1, gainDb: -3 }] };
    const envAfter = { clipId: 'g1', enabled: true, points: [{ id: 'ge-1', beatOffset: 1, gainDb: -3 }] };
    const expected = {
        trackId: 't1',
        clips: [c1, c2],
        clipOrder: ['c1', 'c2', 'other'],
        midi: {
            clips: [
                { clipId: 'c1', data: { ...makeEmptyMidiData(), notes: { present: true, value: [note1] } } },
                { clipId: 'c2', data: makeEmptyMidiData() },
                { clipId: 'g1', data: makeEmptyMidiData() },
            ],
            migratedAbsoluteNoteClipIds: { present: true, value: ['c1', 'keep'] },
        },
        clipSatellites: [
            { clipId: 'c1', gainEnvelope: envBefore, warpState: null },
            { clipId: 'c2', gainEnvelope: null, warpState: null },
            { clipId: 'g1', gainEnvelope: null, warpState: null },
        ],
        clipAutomationLanes: [makeLane('l1', 'c1', 1, 0.5), makeLane('l2', 'c2', 5, 0.8)],
    };
    const replacement = {
        trackId: 't1',
        clips: [glued],
        clipOrder: ['g1', 'other'],
        midi: {
            clips: [
                { clipId: 'c1', data: makeEmptyMidiData() },
                { clipId: 'c2', data: makeEmptyMidiData() },
                { clipId: 'g1', data: { ...makeEmptyMidiData(), notes: { present: true, value: [note1] } } },
            ],
            migratedAbsoluteNoteClipIds: { present: true, value: ['g1', 'keep'] },
        },
        clipSatellites: [
            { clipId: 'c1', gainEnvelope: null, warpState: null },
            { clipId: 'c2', gainEnvelope: null, warpState: null },
            { clipId: 'g1', gainEnvelope: envAfter, warpState: null },
        ],
        clipAutomationLanes: [
            {
                ...makeLane('l-glued', 'g1', 1, 0.5),
                points: [
                    { id: 'pt-l1', beat: 1, value: 0.5, curve: 'linear' as const, tension: 0 },
                    { id: 'pt-l2', beat: 5, value: 0.8, curve: 'linear' as const, tension: 0 },
                ],
                objects: [
                    { id: 'obj-l1', laneId: 'l-glued', startBeat: 1, endBeat: 2, points: [], name: 'Obj l1' },
                    { id: 'obj-l2', laneId: 'l-glued', startBeat: 5, endBeat: 6, points: [], name: 'Obj l2' },
                ],
            },
        ],
    };
    return {
        expected,
        replacement,
        entry: {
            action: {
                type: 'glueClips',
                payload: { clipIds: ['c1', 'c2'], targetClipId: 'g1', expected, replacement },
            },
            inverseAction: { type: 'restoreClipGlueState', payload: { expected: replacement, replacement: expected } },
            redoAction: { type: 'restoreClipGlueState', payload: { expected, replacement } },
        },
    };
}

describe('glue, crossfade, and loop session validators (#8312 slice 2)', () => {
    it('accepts rich glueClips entry and rejects satellite, lane, migratedId, geometry, swap, and NaN tampering', () => {
        const { expected, replacement, entry } = makeRichGlueFixture();
        expect(isRestoreClipGlueStatePayload({ expected, replacement })).toBe(true);
        expect(isGlueClipsSessionEntry(asEntry(entry))).toBe(true);

        // Wrong satellite migration
        expect(
            isRestoreClipGlueStatePayload({
                expected,
                replacement: {
                    ...replacement,
                    clipSatellites: replacement.clipSatellites.map((s) =>
                        s.clipId === 'g1' ? { ...s, gainEnvelope: null } : s
                    ),
                },
            })
        ).toBe(false);
        // Wrong automation lane merge / reused lane id
        expect(
            isRestoreClipGlueStatePayload({
                expected,
                replacement: {
                    ...replacement,
                    clipAutomationLanes: [{ ...replacement.clipAutomationLanes[0]!, id: 'l1' }],
                },
            })
        ).toBe(false);
        expect(
            isRestoreClipGlueStatePayload({
                expected,
                replacement: {
                    ...replacement,
                    clipAutomationLanes: [
                        {
                            ...replacement.clipAutomationLanes[0]!,
                            points: [replacement.clipAutomationLanes[0]!.points[0]!],
                        },
                    ],
                },
            })
        ).toBe(false);
        // Wrong migratedAbsoluteNoteClipIds order/content
        expect(
            isRestoreClipGlueStatePayload({
                expected,
                replacement: {
                    ...replacement,
                    midi: {
                        ...replacement.midi,
                        migratedAbsoluteNoteClipIds: { present: true, value: ['keep', 'g1'] },
                    },
                },
            })
        ).toBe(false);
        // Track mismatch, MIDI id order mismatch, glued name/fade mismatch, broken swap, extra key
        expect(isRestoreClipGlueStatePayload({ expected, replacement: { ...replacement, trackId: 't2' } })).toBe(false);
        expect(
            isRestoreClipGlueStatePayload({
                expected,
                replacement: {
                    ...replacement,
                    midi: { ...replacement.midi, clips: [...replacement.midi.clips].reverse() },
                },
            })
        ).toBe(false);
        expect(
            isGlueClipsSessionEntry(
                asEntry({
                    ...entry,
                    action: {
                        ...entry.action,
                        payload: {
                            ...entry.action.payload,
                            replacement: { ...replacement, clips: [{ ...replacement.clips[0]!, name: 'Wrong' }] },
                        },
                    },
                })
            )
        ).toBe(false);
        expect(
            isGlueClipsSessionEntry(
                asEntry({
                    ...entry,
                    redoAction: {
                        type: 'restoreClipGlueState',
                        payload: { expected: replacement, replacement: expected },
                    },
                })
            )
        ).toBe(false);
        expect(
            isGlueClipsSessionEntry(
                asEntry({ ...entry, action: { ...entry.action, payload: { ...entry.action.payload, extra: 1 } } })
            )
        ).toBe(false);
        expect(
            isRestoreClipGlueStatePayload({
                expected: {
                    ...expected,
                    midi: { ...expected.midi, migratedAbsoluteNoteClipIds: { present: true, value: ['c1', 'g1'] } },
                },
                replacement,
            })
        ).toBe(false);
        expect(
            isGlueClipsSessionEntry(
                asEntry({
                    ...entry,
                    action: {
                        ...entry.action,
                        payload: {
                            ...entry.action.payload,
                            expected: {
                                ...expected,
                                clips: [{ ...expected.clips[0]!, gain: Number.NaN }, expected.clips[1]!],
                            },
                        },
                    },
                })
            )
        ).toBe(false);
        expect(
            isRestoreClipGlueStatePayload({
                expected,
                replacement: {
                    ...replacement,
                    clipAutomationLanes: [{ ...replacement.clipAutomationLanes[0]!, parameterName: 'Other' }],
                },
            })
        ).toBe(false);
        for (const extra of [{ midiOffsetBeats: 4 }, { loopLength: 4 }]) {
            const forgedAfter = { ...replacement, clips: [{ ...replacement.clips[0]!, ...extra }] };
            expect(isRestoreClipGlueStatePayload({ expected, replacement: forgedAfter })).toBe(false);
            expect(
                isGlueClipsSessionEntry(
                    asEntry({
                        action: { ...entry.action, payload: { ...entry.action.payload, replacement: forgedAfter } },
                        inverseAction: {
                            type: 'restoreClipGlueState',
                            payload: { expected: forgedAfter, replacement: expected },
                        },
                        redoAction: { type: 'restoreClipGlueState', payload: { expected, replacement: forgedAfter } },
                    })
                )
            ).toBe(false);
        }
        const badGluedMidi = (patch: Record<string, unknown>) =>
            isRestoreClipGlueStatePayload({
                expected,
                replacement: {
                    ...replacement,
                    midi: {
                        ...replacement.midi,
                        clips: replacement.midi.clips.map((item) =>
                            item.clipId === 'g1' ? { clipId: 'g1', data: { ...item.data, ...patch } } : item
                        ),
                    },
                },
            });
        expect(
            badGluedMidi({
                notes: {
                    present: true,
                    value: [{ id: 'n1', pitch: 62, startBeat: 0, duration: 1, velocity: 100, channel: 0 }],
                },
            })
        ).toBe(false);
        expect(
            badGluedMidi({
                controlChanges: {
                    present: true,
                    value: [{ id: 'cc1', controller: 7, value: 100, beat: 0, channel: 0 }],
                },
            })
        ).toBe(false);
        expect(
            badGluedMidi({
                pitchBends: {
                    present: true,
                    value: [{ id: 'pb1', value: 120, beat: 0, channel: 0 }],
                },
            })
        ).toBe(false);
    });

    it('enforces crossfade no-op, pre-roll clamp, audioOffset bounds, loopOrigin preservation, and swap invariants', () => {
        const previous = {
            clipAEndBeat: 4,
            clipAFadeOutBeats: 0,
            clipBStartBeat: 4,
            clipBFadeInBeats: 0,
            clipBAudioOffsetBeats: 1,
            clipBMidiOffsetBeats: 1,
            clipBLoopOriginBeat: 2,
            clipBAudioSource: {},
        };
        const next = {
            clipAEndBeat: 4.25,
            clipAFadeOutBeats: 0.5,
            clipBStartBeat: 3.75,
            clipBFadeInBeats: 0.5,
            clipBAudioOffsetBeats: 0.75,
            clipBMidiOffsetBeats: 0.75,
            clipBLoopOriginBeat: 2,
            clipBAudioSource: { audioOffsetSeconds: 0.5, audioUnwrappedOffsetSeconds: 0.5 },
        };
        const cfEntry = (
            prev: Record<string, unknown>,
            nxt: Record<string, unknown>,
            options: { swap?: boolean; actionExtra?: Record<string, unknown> } = {}
        ) => {
            const swap = options.swap ?? true;
            return isCrossfadeClipsSessionEntry(
                asEntry({
                    action: {
                        type: 'crossfadeClips',
                        payload: { clipAId: 'a', clipBId: 'b', ...options.actionExtra },
                    },
                    inverseAction: {
                        type: 'restoreCrossfadeClips',
                        payload: { clipAId: 'a', clipBId: 'b', expected: nxt, replacement: prev },
                    },
                    redoAction: {
                        type: 'restoreCrossfadeClips',
                        payload: {
                            clipAId: 'a',
                            clipBId: 'b',
                            expected: swap ? prev : nxt,
                            replacement: swap ? nxt : prev,
                        },
                    },
                })
            );
        };
        expect(
            isRestoreCrossfadeClipsPayload({ clipAId: 'a', clipBId: 'b', expected: next, replacement: previous })
        ).toBe(true);
        expect(cfEntry(previous, next)).toBe(true);

        const baseNoOp = { clipAEndBeat: 4, clipAFadeOutBeats: 0, clipBStartBeat: 4, clipBFadeInBeats: 0 };
        expect(
            isRestoreCrossfadeClipsPayload({
                clipAId: 'a',
                clipBId: 'b',
                expected: { ...baseNoOp, clipBLoopOriginBeat: 1 },
                replacement: { ...baseNoOp, clipBLoopOriginBeat: 2 },
            })
        ).toBe(false);
        expect(
            isRestoreCrossfadeClipsPayload({
                clipAId: 'a',
                clipBId: 'b',
                expected: { ...baseNoOp, clipBAudioSource: {} },
                replacement: baseNoOp,
            })
        ).toBe(false);
        expect(
            cfEntry(baseNoOp, {
                clipAEndBeat: 4.25,
                clipAFadeOutBeats: 0.5,
                clipBStartBeat: 3.75,
                clipBFadeInBeats: 0.5,
            })
        ).toBe(false);
        expect(cfEntry(previous, { ...next, clipBLoopOriginBeat: 1.5 })).toBe(false);
        expect(cfEntry(previous, next, { actionExtra: { extra: 1 } })).toBe(false);
        expect(cfEntry(previous, { ...next, clipBAudioOffsetBeats: -1 })).toBe(false);
        expect(cfEntry(previous, { ...next, clipBAudioSource: {} })).toBe(false);
        expect(cfEntry(previous, next, { swap: false })).toBe(false);
        expect(
            cfEntry(
                { ...previous, clipBAudioSource: { audioOffsetSeconds: 0 }, clipBAudioOffsetBeats: 4 },
                {
                    ...next,
                    clipBAudioSource: { audioOffsetSeconds: 0, audioUnwrappedOffsetSeconds: 0 },
                    clipBAudioOffsetBeats: 3.75,
                }
            )
        ).toBe(false);
        const stillPrev = { ...previous, clipBAudioSource: { audioOffsetSeconds: 1, audioUnwrappedOffsetSeconds: 1 } };
        expect(
            cfEntry(stillPrev, {
                ...stillPrev,
                clipAEndBeat: 4.25,
                clipAFadeOutBeats: 0.25,
                clipBFadeInBeats: 0.25,
                clipBAudioSource: { audioOffsetSeconds: 1, audioUnwrappedOffsetSeconds: 2 },
            })
        ).toBe(false);
        const canonPrev = {
            ...previous,
            clipBAudioSource: { audioOffsetSeconds: 1, audioUnwrappedOffsetSeconds: 1, audioLoopStartSeconds: 0.5 },
        };
        const canonBase = { ...next, clipBAudioSource: canonPrev.clipBAudioSource };
        const canonValid = {
            ...canonPrev.clipBAudioSource,
            audioOffsetSeconds: 0.75,
            audioUnwrappedOffsetSeconds: 0.75,
        };
        expect(cfEntry(canonPrev, { ...canonBase, clipBAudioSource: canonValid })).toBe(true);
        expect(cfEntry(canonPrev, { ...canonBase, clipBAudioSource: { ...canonValid, audioOffsetSeconds: -1 } })).toBe(
            false
        );
        expect(cfEntry(canonPrev, { ...canonBase, clipBAudioSource: { ...canonValid, audioOffsetSeconds: 2 } })).toBe(
            false
        );
        expect(
            cfEntry(canonPrev, {
                ...canonBase,
                clipBAudioSource: { ...canonValid, audioUnwrappedOffsetSeconds: 2 },
            })
        ).toBe(false);
        expect(
            cfEntry(canonPrev, {
                ...canonBase,
                clipBAudioSource: { ...canonValid, audioLoopStartSeconds: 0.75 },
            })
        ).toBe(false);
        expect(
            cfEntry(canonPrev, {
                ...canonBase,
                clipBAudioSource: { audioOffsetSeconds: 0.75, audioLoopStartSeconds: 0.5 },
            })
        ).toBe(false);
        expect(cfEntry(previous, { ...next, clipBAudioSource: { audioOffsetSeconds: 0.5 } })).toBe(false);
        const { clipBAudioSource: _p, ...beatPrev } = previous;
        const { clipBAudioSource: _n, ...beatNext } = next;
        expect(cfEntry(beatPrev, beatNext)).toBe(true);
        expect(cfEntry(beatPrev, { ...beatNext, clipBLoopOriginBeat: 999 })).toBe(false);
        expect(
            cfEntry(
                { ...previous, clipBAudioSource: {} },
                {
                    ...next,
                    clipBStartBeat: previous.clipBStartBeat,
                    clipAFadeOutBeats: 0.25,
                    clipBFadeInBeats: 0.25,
                    clipBAudioOffsetBeats: previous.clipBAudioOffsetBeats,
                    clipBMidiOffsetBeats: previous.clipBMidiOffsetBeats,
                    clipBAudioSource: {},
                }
            )
        ).toBe(false);
        const unloopedPrev = { ...previous, clipBAudioSource: { audioOffsetSeconds: 1 } };
        const unloopedNext = {
            ...next,
            clipBAudioSource: { audioOffsetSeconds: 0.75, audioUnwrappedOffsetSeconds: 0.75 },
        };
        expect(cfEntry(unloopedPrev, unloopedNext)).toBe(true);
        const matGrid = {
            audioLoopStartSeconds: 1,
            audioLoopPassEntrySeconds: 1,
            audioLoopPassOriginBeat: 4,
        };
        expect(
            cfEntry(unloopedPrev, {
                ...unloopedNext,
                clipBAudioSource: { ...unloopedNext.clipBAudioSource, ...matGrid },
            })
        ).toBe(true);
        expect(
            cfEntry(unloopedPrev, {
                ...unloopedNext,
                clipBAudioSource: { ...unloopedNext.clipBAudioSource, ...matGrid, audioLoopPassOriginBeat: 99999 },
            })
        ).toBe(false);
        expect(
            cfEntry(unloopedPrev, {
                ...unloopedNext,
                clipBAudioSource: { ...unloopedNext.clipBAudioSource, audioLoopStartSeconds: 1 },
            })
        ).toBe(false);
    });

    it('validates setClipLoop and setClipLoopLength edge cases', () => {
        const loopEntry = (expected: Record<string, unknown>, replacement: Record<string, unknown>, enabled = true) =>
            isSetClipLoopSessionEntry(
                asEntry({
                    action: { type: 'setClipLoop', payload: { clipId: 'c1', enabled } },
                    inverseAction: { type: 'restoreClipLoop', payload: { clipId: 'c1', expected, replacement } },
                    redoAction: {
                        type: 'restoreClipLoop',
                        payload: { clipId: 'c1', expected: replacement, replacement: expected },
                    },
                })
            );
        const lenEntry = (loopLength: number) =>
            isSetClipLoopLengthSessionEntry(
                asEntry({
                    action: { type: 'setClipLoopLength', payload: { clipId: 'c1', loopLength } },
                    inverseAction: {
                        type: 'restoreClipLoopLength',
                        payload: {
                            clipId: 'c1',
                            expected: { present: true, value: 4 },
                            replacement: { present: false, value: 0 },
                        },
                    },
                    redoAction: {
                        type: 'restoreClipLoopLength',
                        payload: {
                            clipId: 'c1',
                            expected: { present: false, value: 0 },
                            replacement: { present: true, value: 4 },
                        },
                    },
                })
            );
        expect(
            isRestoreClipLoopPayload({
                clipId: 'c1',
                expected: { present: true, enabled: true },
                replacement: { present: false, enabled: false, loopOriginBeat: Number.NaN },
            })
        ).toBe(false);
        expect(
            loopEntry(
                { present: true, enabled: true, loopOriginBeat: 0 },
                { present: false, enabled: false, loopOriginBeat: null }
            )
        ).toBe(true);
        expect(
            loopEntry(
                { present: true, enabled: false, loopOriginBeat: 0 },
                { present: true, enabled: true, loopOriginBeat: 0 },
                false
            )
        ).toBe(true);
        expect(
            loopEntry(
                { present: true, enabled: false, loopOriginBeat: null },
                { present: true, enabled: true, loopOriginBeat: null },
                false
            )
        ).toBe(true);
        expect(
            loopEntry(
                { present: true, enabled: false, loopOriginBeat: null },
                { present: true, enabled: true, loopOriginBeat: 0 },
                false
            )
        ).toBe(false);
        expect(
            loopEntry(
                { present: true, enabled: false, loopOriginBeat: 4 },
                { present: true, enabled: true, loopOriginBeat: 0 },
                false
            )
        ).toBe(false);
        expect(
            loopEntry(
                { present: true, enabled: true, loopOriginBeat: null },
                { present: false, enabled: false, loopOriginBeat: null }
            )
        ).toBe(false);
        expect(
            loopEntry({ present: true, enabled: true }, { present: false, enabled: false, loopOriginBeat: null })
        ).toBe(true);
        expect(loopEntry({ present: true, enabled: true, loopOriginBeat: 0 }, { present: false, enabled: false })).toBe(
            false
        );
        expect(
            isRestoreClipLoopLengthPayload({
                clipId: 'c1',
                expected: { present: true, value: 0 },
                replacement: { present: false, value: 0 },
            })
        ).toBe(false);
        expect(lenEntry(4)).toBe(true);
        expect(lenEntry(2)).toBe(false);
    });

    it('validates optional loopLength snapshots on a setClipLoop replay (#8996)', () => {
        const loopEntry = (expected: Record<string, unknown>, replacement: Record<string, unknown>, enabled = true) =>
            isSetClipLoopSessionEntry(
                asEntry({
                    action: { type: 'setClipLoop', payload: { clipId: 'c1', enabled } },
                    inverseAction: { type: 'restoreClipLoop', payload: { clipId: 'c1', expected, replacement } },
                    redoAction: {
                        type: 'restoreClipLoop',
                        payload: { clipId: 'c1', expected: replacement, replacement: expected },
                    },
                })
            );
        const previous = { present: false, enabled: false, loopOriginBeat: null };
        expect(loopEntry({ present: true, enabled: true, loopLength: 4 }, { ...previous, loopLength: null })).toBe(
            true
        );
        expect(
            loopEntry(
                { present: true, enabled: false, loopLength: 4 },
                { present: true, enabled: true, loopOriginBeat: 1, loopLength: null },
                false
            )
        ).toBe(false);
        expect(loopEntry({ present: true, enabled: true, loopLength: 4 }, previous)).toBe(false);
        expect(loopEntry({ present: true, enabled: true, loopLength: 4 }, { ...previous, loopLength: 4 })).toBe(false);
        expect(
            loopEntry({ present: true, enabled: false }, { present: true, enabled: true, loopOriginBeat: 1 }, false)
        ).toBe(true);
        for (const loopLength of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '4']) {
            expect(loopEntry({ present: true, enabled: true, loopLength }, { ...previous, loopLength: null })).toBe(
                false
            );
        }
        expect(loopEntry({ present: true, enabled: true }, { ...previous, loopLength: 0 })).toBe(false);
        expect(
            isRestoreClipLoopPayload({
                clipId: 'c1',
                expected: { present: true, enabled: true, loopLength: 0 },
                replacement: { present: false, enabled: false },
            })
        ).toBe(false);
    });
});
