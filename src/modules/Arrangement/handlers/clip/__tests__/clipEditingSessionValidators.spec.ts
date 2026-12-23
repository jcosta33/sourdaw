import { describe, expect, it } from 'vitest';

import { type HandlerSessionActionEntry } from '#/utils/handlerContract';

import {
    isFitClipToBeatsSessionEntry,
    isRestoreClipStretchStatePayload,
    isSetClipStretchModeSessionEntry,
    isSetClipStretchRatioSessionEntry,
} from '../../clipStretch/isClipStretchSessionEntry';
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

function makeGlueClip(id: string, startBeat: number, endBeat: number, name: string) {
    return {
        id,
        trackId: 't1',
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

function makeGlueEntry() {
    const c1 = makeGlueClip('c1', 0, 4, 'A');
    const c2 = makeGlueClip('c2', 4, 8, 'B');
    const glued = makeGlueClip('g1', 0, 8, 'A (glued)');
    const satellites = [
        { clipId: 'c1', gainEnvelope: null, warpState: null },
        { clipId: 'c2', gainEnvelope: null, warpState: null },
        { clipId: 'g1', gainEnvelope: null, warpState: null },
    ];
    const midiClips = [
        { clipId: 'c1', data: makeEmptyMidiData() },
        { clipId: 'c2', data: makeEmptyMidiData() },
        { clipId: 'g1', data: makeEmptyMidiData() },
    ];
    const expected = {
        trackId: 't1',
        clips: [c1, c2],
        clipOrder: ['c1', 'c2', 'other'],
        midi: { clips: midiClips, migratedAbsoluteNoteClipIds: { present: false, value: [] } },
        clipSatellites: satellites,
        clipAutomationLanes: [],
    };
    const replacement = {
        trackId: 't1',
        clips: [glued],
        clipOrder: ['g1', 'other'],
        midi: { clips: midiClips, migratedAbsoluteNoteClipIds: { present: false, value: [] } },
        clipSatellites: satellites,
        clipAutomationLanes: [],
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

function makeGuard(copyId: string) {
    return {
        entityJson: JSON.stringify(makeGlueClip(copyId, 0, 4, 'Copy')),
        midiByClipIdJson: JSON.stringify({}),
        clipSatellitesJson: JSON.stringify([{ clipId: copyId, gainEnvelope: null, warpState: null }]),
        clipAutomationLanesJson: JSON.stringify([]),
    };
}

describe('clip editing session validators (#8312 slice 2)', () => {
    it('accepts valid glueClips entry and rejects tampered clipOrder, non-adjacent sources, and extra keys', () => {
        const { expected, replacement, entry } = makeGlueEntry();
        expect(isRestoreClipGlueStatePayload({ expected, replacement })).toBe(true);
        expect(isGlueClipsSessionEntry(asEntry(entry))).toBe(true);

        expect(isRestoreClipGlueStatePayload({ expected, replacement, extra: 1 })).toBe(false);
        expect(
            isRestoreClipGlueStatePayload({
                expected,
                replacement: { ...replacement, clipOrder: ['other', 'g1'] },
            })
        ).toBe(false);
        expect(
            isRestoreClipGlueStatePayload({
                expected,
                replacement: {
                    ...replacement,
                    clipSatellites: [...replacement.clipSatellites].reverse(),
                },
            })
        ).toBe(false);

        const gapExpected = { ...expected, clips: [makeGlueClip('c1', 0, 3, 'A'), makeGlueClip('c2', 4, 8, 'B')] };
        expect(
            isGlueClipsSessionEntry(
                asEntry({
                    action: {
                        type: 'glueClips',
                        payload: { clipIds: ['c1', 'c2'], targetClipId: 'g1', expected: gapExpected, replacement },
                    },
                    inverseAction: {
                        type: 'restoreClipGlueState',
                        payload: { expected: replacement, replacement: gapExpected },
                    },
                    redoAction: {
                        type: 'restoreClipGlueState',
                        payload: { expected: gapExpected, replacement },
                    },
                })
            )
        ).toBe(false);

        const noteFixture = [{ id: 'n1', pitch: 60, startBeat: 0, duration: 1, velocity: 100, channel: 0 }];
        const nonEmptyMidiData = { ...makeEmptyMidiData(), notes: { present: true, value: noteFixture } };
        expect(
            isRestoreClipGlueStatePayload({
                expected: {
                    ...expected,
                    midi: {
                        ...expected.midi,
                        clips: [
                            { clipId: 'c1', data: makeEmptyMidiData() },
                            { clipId: 'c2', data: makeEmptyMidiData() },
                            { clipId: 'g1', data: nonEmptyMidiData },
                        ],
                    },
                },
                replacement,
            })
        ).toBe(false);
        expect(
            isRestoreClipGlueStatePayload({
                expected,
                replacement: {
                    ...replacement,
                    midi: {
                        ...replacement.midi,
                        clips: [
                            { clipId: 'c1', data: nonEmptyMidiData },
                            { clipId: 'c2', data: makeEmptyMidiData() },
                            { clipId: 'g1', data: makeEmptyMidiData() },
                        ],
                    },
                },
            })
        ).toBe(false);
        expect(
            isGlueClipsSessionEntry(
                asEntry({
                    ...entry,
                    action: { ...entry.action, payload: { ...entry.action.payload, extra: 1 } },
                })
            )
        ).toBe(false);
    });

    it('accepts valid crossfadeClips entry (including empty previous audioSource) and rejects bad audioSource or midi offset', () => {
        const previous = {
            clipAEndBeat: 4,
            clipAFadeOutBeats: 0,
            clipBStartBeat: 4,
            clipBFadeInBeats: 0,
            clipBMidiOffsetBeats: 1,
            clipBAudioSource: {},
        };
        const next = {
            clipAEndBeat: 4.25,
            clipAFadeOutBeats: 0.5,
            clipBStartBeat: 3.75,
            clipBFadeInBeats: 0.5,
            clipBMidiOffsetBeats: 0.75,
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

        expect(
            isRestoreCrossfadeClipsPayload({ clipAId: 'a', clipBId: 'a', expected: next, replacement: previous })
        ).toBe(false);
        expect(
            isRestoreCrossfadeClipsPayload({
                clipAId: 'a',
                clipBId: 'b',
                expected: { ...next, clipBAudioSource: { audioLoopStartSeconds: 1 } },
                replacement: previous,
            })
        ).toBe(false);
        expect(
            isCrossfadeClipsSessionEntry(
                asEntry({
                    action: { type: 'crossfadeClips', payload: { clipAId: 'a', clipBId: 'b' } },
                    inverseAction: {
                        type: 'restoreCrossfadeClips',
                        payload: {
                            clipAId: 'a',
                            clipBId: 'b',
                            expected: { ...next, clipBMidiOffsetBeats: 0.9 },
                            replacement: previous,
                        },
                    },
                    redoAction: {
                        type: 'restoreCrossfadeClips',
                        payload: {
                            clipAId: 'a',
                            clipBId: 'b',
                            expected: previous,
                            replacement: { ...next, clipBMidiOffsetBeats: 0.9 },
                        },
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
        expect(
            isCrossfadeClipsSessionEntry(
                asEntry({
                    action: { type: 'crossfadeClips', payload: { clipAId: 'a', clipBId: 'b' } },
                    inverseAction: {
                        type: 'restoreCrossfadeClips',
                        payload: {
                            clipAId: 'a',
                            clipBId: 'b',
                            expected: { ...next, clipBAudioSource: {} },
                            replacement: previous,
                        },
                    },
                    redoAction: {
                        type: 'restoreCrossfadeClips',
                        payload: {
                            clipAId: 'a',
                            clipBId: 'b',
                            expected: previous,
                            replacement: { ...next, clipBAudioSource: {} },
                        },
                    },
                })
            )
        ).toBe(false);
    });

    it('validates setClipLoop and setClipLoopLength contracts and rejects stripped anchors or no-ops', () => {
        expect(
            isRestoreClipLoopPayload({
                clipId: 'c1',
                expected: { present: true, enabled: true },
                replacement: { present: false, enabled: false, loopOriginBeat: null },
            })
        ).toBe(true);
        expect(
            isRestoreClipLoopPayload({
                clipId: 'c1',
                expected: { present: false, enabled: true },
                replacement: { present: false, enabled: false, loopOriginBeat: null },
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
                            expected: { present: true, enabled: true },
                            replacement: { present: false, enabled: false },
                        },
                    },
                    redoAction: {
                        type: 'restoreClipLoop',
                        payload: {
                            clipId: 'c1',
                            expected: { present: false, enabled: false },
                            replacement: { present: true, enabled: true },
                        },
                    },
                })
            )
        ).toBe(false);

        expect(
            isRestoreClipLoopLengthPayload({
                clipId: 'c1',
                expected: { present: true, value: 4 },
                replacement: { present: false, value: 0 },
            })
        ).toBe(true);
        expect(
            isRestoreClipLoopLengthPayload({
                clipId: 'c1',
                expected: { present: false, value: 2 },
                replacement: { present: true, value: 4 },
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

    it('validates stretch mode, ratio, and fitClipToBeats transitions strictly', () => {
        const base = {
            startBeat: 0,
            endBeat: 4,
            mode: { present: true, value: 'repitch' as const },
            ratio: { present: false, value: 1 },
        };
        const halved = { ...base, endBeat: 2, ratio: { present: true, value: 2 } };
        expect(isRestoreClipStretchStatePayload({ clipId: 'c1', expected: halved, replacement: base })).toBe(true);
        expect(
            isRestoreClipStretchStatePayload({
                clipId: 'c1',
                expected: { ...halved, startBeat: 1 },
                replacement: base,
            })
        ).toBe(false);
        expect(
            isSetClipStretchRatioSessionEntry(
                asEntry({
                    action: { type: 'setClipStretchRatio', payload: { clipId: 'c1', ratio: 2 } },
                    inverseAction: {
                        type: 'restoreClipStretchState',
                        payload: { clipId: 'c1', expected: halved, replacement: base },
                    },
                    redoAction: {
                        type: 'restoreClipStretchState',
                        payload: { clipId: 'c1', expected: base, replacement: halved },
                    },
                })
            )
        ).toBe(true);
        expect(
            isSetClipStretchRatioSessionEntry(
                asEntry({
                    action: { type: 'setClipStretchRatio', payload: { clipId: 'c1', ratio: 2 } },
                    inverseAction: {
                        type: 'restoreClipStretchState',
                        payload: { clipId: 'c1', expected: { ...halved, endBeat: 4 }, replacement: base },
                    },
                    redoAction: {
                        type: 'restoreClipStretchState',
                        payload: { clipId: 'c1', expected: base, replacement: { ...halved, endBeat: 4 } },
                    },
                })
            )
        ).toBe(false);

        const offPrev = { ...base, mode: { present: true, value: 'off' as const } };
        const fitNext = {
            startBeat: 0,
            endBeat: 8,
            mode: { present: true, value: 'repitch' as const },
            ratio: { present: true, value: 0.5 },
        };
        expect(
            isFitClipToBeatsSessionEntry(
                asEntry({
                    action: { type: 'fitClipToBeats', payload: { clipId: 'c1', targetBeats: 8 } },
                    inverseAction: {
                        type: 'restoreClipStretchState',
                        payload: { clipId: 'c1', expected: fitNext, replacement: offPrev },
                    },
                    redoAction: {
                        type: 'restoreClipStretchState',
                        payload: { clipId: 'c1', expected: offPrev, replacement: fitNext },
                    },
                })
            )
        ).toBe(true);

        const modeNext = { ...base, mode: { present: true, value: 'timestretch' as const } };
        expect(
            isSetClipStretchModeSessionEntry(
                asEntry({
                    action: { type: 'setClipStretchMode', payload: { clipId: 'c1', mode: 'timestretch' } },
                    inverseAction: {
                        type: 'restoreClipStretchState',
                        payload: { clipId: 'c1', expected: modeNext, replacement: base },
                    },
                    redoAction: {
                        type: 'restoreClipStretchState',
                        payload: { clipId: 'c1', expected: base, replacement: modeNext },
                    },
                })
            )
        ).toBe(true);
    });

    it('validates duplicateClip and duplicateClipToNextBar four-key guards and retiredTakeLanes', () => {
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
        expect(
            isDuplicateClipSessionEntry(
                asEntry({
                    ...valid,
                    inverseAction: {
                        type: 'discardDuplicatedClip',
                        payload: {
                            clipId: 'copy',
                            generatedMidiStateGuard: { entityJson: '{"id":"copy"}', midiByClipIdJson: '{}' },
                        },
                    },
                })
            )
        ).toBe(false);
        expect(
            isDuplicateClipSessionEntry(
                asEntry({
                    ...valid,
                    inverseAction: {
                        type: 'discardDuplicatedClip',
                        payload: { clipId: 'copy', generatedMidiStateGuard: makeGuard('other') },
                    },
                })
            )
        ).toBe(false);
        expect(
            isDuplicateClipSessionEntry(
                asEntry({
                    ...valid,
                    inverseAction: {
                        type: 'discardDuplicatedClip',
                        payload: {
                            clipId: 'copy',
                            generatedMidiStateGuard: {
                                ...makeGuard('copy'),
                                entityJson: JSON.stringify({ id: 'copy' }),
                            },
                        },
                    },
                })
            )
        ).toBe(false);
        expect(
            isDuplicateClipSessionEntry(
                asEntry({
                    ...valid,
                    inverseAction: {
                        type: 'discardDuplicatedClip',
                        payload: {
                            clipId: 'copy',
                            generatedMidiStateGuard: makeGuard('copy'),
                            retiredTakeLanes: [{ bad: true }],
                        },
                    },
                })
            )
        ).toBe(false);
    });
});
