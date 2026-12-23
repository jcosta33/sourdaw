import { describe, expect, it } from 'vitest';

import { type HandlerSessionActionEntry } from '#/utils/handlerContract';

import {
    isRestoreClipLoopLengthPayload,
    isRestoreClipLoopPayload,
    isSetClipLoopLengthSessionEntry,
    isSetClipLoopSessionEntry,
} from '../isClipLoopSessionEntry';
import { isCrossfadeClipsSessionEntry, isRestoreCrossfadeClipsPayload } from '../isCrossfadeClipsSessionEntry';
import { isDuplicateClipSessionEntry, isDuplicateClipToNextBarSessionEntry } from '../isDuplicateClipSessionEntry';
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

function makeGuard(copyId: string, trackId = 't1') {
    return {
        entityJson: JSON.stringify(makeClip(copyId, 0, 4, 'Copy', trackId)),
        midiByClipIdJson: JSON.stringify({
            [copyId]: {
                notes: { present: false, value: [] },
                cc: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
                migrated: false,
            },
        }),
        clipSatellitesJson: JSON.stringify([{ clipId: copyId, gainEnvelope: null, warpState: null }]),
        clipAutomationLanesJson: JSON.stringify([makeLane('lane-copy', copyId, 1, 0.5, trackId)]),
    };
}

describe('glue, crossfade, loop, and duplicate session validators (#8312 slice 2)', () => {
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
            clipBAudioSource: { audioOffsetSeconds: 0.5 },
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
                { ...next, clipBAudioSource: { audioOffsetSeconds: 0 }, clipBAudioOffsetBeats: 3.75 }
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
    });

    it('validates setClipLoop and setClipLoopLength edge cases', () => {
        const loopEntry = (expected: Record<string, unknown>, replacement: Record<string, unknown>) =>
            isSetClipLoopSessionEntry(
                asEntry({
                    action: { type: 'setClipLoop', payload: { clipId: 'c1', enabled: true } },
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
        ).toBe(false);
        expect(
            loopEntry({ present: true, enabled: true }, { present: false, enabled: false, loopOriginBeat: null })
        ).toBe(true);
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

    it('validates duplicateClip exact clip snapshot, serialized MIDI entry, lane trackId, and retiredTakeLanes trackId', () => {
        const valid = {
            action: { type: 'duplicateClip', payload: { clipId: 'src', targetClipId: 'copy' } },
            inverseAction: {
                type: 'discardDuplicatedClip',
                payload: { clipId: 'copy', generatedMidiStateGuard: makeGuard('copy') },
            },
        };
        expect(isDuplicateClipSessionEntry(asEntry(valid))).toBe(true);
        expect(
            isDuplicateClipToNextBarSessionEntry(
                asEntry({ ...valid, action: { ...valid.action, type: 'duplicateClipToNextBar' } })
            )
        ).toBe(true);

        const tamperGuard = (overrides: Record<string, unknown>) =>
            isDuplicateClipSessionEntry(
                asEntry({
                    ...valid,
                    inverseAction: {
                        type: 'discardDuplicatedClip',
                        payload: { clipId: 'copy', generatedMidiStateGuard: { ...makeGuard('copy'), ...overrides } },
                    },
                })
            );
        expect(tamperGuard({ entityJson: JSON.stringify({ id: 'copy' }) })).toBe(false);
        expect(tamperGuard({ entityJson: JSON.stringify(makeClip('copy', -1, 4, 'Copy')) })).toBe(false);
        expect(tamperGuard({ midiByClipIdJson: JSON.stringify({}) })).toBe(false);
        expect(tamperGuard({ midiByClipIdJson: JSON.stringify({ other: {} }) })).toBe(false);
        expect(tamperGuard({ clipAutomationLanesJson: JSON.stringify([makeLane('l-x', 'copy', 1, 0.5, 't2')]) })).toBe(
            false
        );
        expect(
            isDuplicateClipSessionEntry(
                asEntry({
                    ...valid,
                    action: { type: 'duplicateClip', payload: { clipId: 'same', targetClipId: 'same' } },
                    inverseAction: {
                        type: 'discardDuplicatedClip',
                        payload: { clipId: 'same', generatedMidiStateGuard: makeGuard('same') },
                    },
                })
            )
        ).toBe(false);
        expect(
            isDuplicateClipSessionEntry(
                asEntry({
                    ...valid,
                    redoAction: { type: 'duplicateClip', payload: { clipId: 'src', targetClipId: 'copy' } },
                })
            )
        ).toBe(false);
        const withTakeLane = (trackId: string) =>
            isDuplicateClipSessionEntry(
                asEntry({
                    ...valid,
                    inverseAction: {
                        type: 'discardDuplicatedClip',
                        payload: {
                            clipId: 'copy',
                            generatedMidiStateGuard: makeGuard('copy'),
                            retiredTakeLanes: [
                                { laneIndex: 0, lane: { id: 'tl-1', trackId, takes: [], activeCompRegions: [] } },
                            ],
                        },
                    },
                })
            );
        expect(withTakeLane('t1')).toBe(true);
        expect(withTakeLane('t2')).toBe(false);
    });
});
