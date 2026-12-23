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
        expect(
            isRestoreCrossfadeClipsPayload({ clipAId: 'a', clipBId: 'b', expected: next, replacement: previous })
        ).toBe(true);
        expect(
            isCrossfadeClipsSessionEntry(
                asEntry({
                    action: { type: 'crossfadeClips', payload: { clipAId: 'a', clipBId: 'b' } },
                    inverseAction: {
                        type: 'restoreCrossfadeClips',
                        payload: { clipAId: 'a', clipBId: 'b', expected: next, replacement: previous },
                    },
                    redoAction: {
                        type: 'restoreCrossfadeClips',
                        payload: { clipAId: 'a', clipBId: 'b', expected: previous, replacement: next },
                    },
                })
            )
        ).toBe(true);

        // Anchor-only no-op and {} vs absent no-op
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
        // Zero pre-roll retreat rejected
        expect(
            isCrossfadeClipsSessionEntry(
                asEntry({
                    action: { type: 'crossfadeClips', payload: { clipAId: 'a', clipBId: 'b' } },
                    inverseAction: {
                        type: 'restoreCrossfadeClips',
                        payload: {
                            clipAId: 'a',
                            clipBId: 'b',
                            expected: {
                                clipAEndBeat: 4.25,
                                clipAFadeOutBeats: 0.5,
                                clipBStartBeat: 3.75,
                                clipBFadeInBeats: 0.5,
                            },
                            replacement: baseNoOp,
                        },
                    },
                    redoAction: {
                        type: 'restoreCrossfadeClips',
                        payload: {
                            clipAId: 'a',
                            clipBId: 'b',
                            expected: baseNoOp,
                            replacement: {
                                clipAEndBeat: 4.25,
                                clipAFadeOutBeats: 0.5,
                                clipBStartBeat: 3.75,
                                clipBFadeInBeats: 0.5,
                            },
                        },
                    },
                })
            )
        ).toBe(false);
        // Altered loopOriginBeat when canonical clock present, empty next.clipBAudioSource, bad swap, extra key
        const badLoop = { ...next, clipBLoopOriginBeat: 1.5 };
        expect(
            isCrossfadeClipsSessionEntry(
                asEntry({
                    action: { type: 'crossfadeClips', payload: { clipAId: 'a', clipBId: 'b' } },
                    inverseAction: {
                        type: 'restoreCrossfadeClips',
                        payload: { clipAId: 'a', clipBId: 'b', expected: badLoop, replacement: previous },
                    },
                    redoAction: {
                        type: 'restoreCrossfadeClips',
                        payload: { clipAId: 'a', clipBId: 'b', expected: previous, replacement: badLoop },
                    },
                })
            )
        ).toBe(false);
        expect(
            isCrossfadeClipsSessionEntry(
                asEntry({
                    action: { type: 'crossfadeClips', payload: { clipAId: 'a', clipBId: 'b', extra: 1 } },
                    inverseAction: {
                        type: 'restoreCrossfadeClips',
                        payload: { clipAId: 'a', clipBId: 'b', expected: next, replacement: previous },
                    },
                    redoAction: {
                        type: 'restoreCrossfadeClips',
                        payload: { clipAId: 'a', clipBId: 'b', expected: previous, replacement: next },
                    },
                })
            )
        ).toBe(false);
    });

    it('validates setClipLoop and setClipLoopLength edge cases', () => {
        expect(
            isRestoreClipLoopPayload({
                clipId: 'c1',
                expected: { present: true, enabled: true },
                replacement: { present: false, enabled: false, loopOriginBeat: Number.NaN },
            })
        ).toBe(false);
        expect(
            isSetClipLoopSessionEntry(
                asEntry({
                    action: { type: 'setClipLoop', payload: { clipId: 'c1', enabled: true } },
                    inverseAction: {
                        type: 'restoreClipLoop',
                        payload: {
                            clipId: 'c1',
                            expected: { present: true, enabled: true, loopOriginBeat: 0 },
                            replacement: { present: false, enabled: false, loopOriginBeat: null },
                        },
                    },
                    redoAction: {
                        type: 'restoreClipLoop',
                        payload: {
                            clipId: 'c1',
                            expected: { present: false, enabled: false, loopOriginBeat: null },
                            replacement: { present: true, enabled: true, loopOriginBeat: 0 },
                        },
                    },
                })
            )
        ).toBe(false);
        expect(
            isRestoreClipLoopLengthPayload({
                clipId: 'c1',
                expected: { present: true, value: 0 },
                replacement: { present: false, value: 0 },
            })
        ).toBe(false);
        expect(
            isSetClipLoopLengthSessionEntry(
                asEntry({
                    action: { type: 'setClipLoopLength', payload: { clipId: 'c1', loopLength: 4 } },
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
            )
        ).toBe(true);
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
    });
});
