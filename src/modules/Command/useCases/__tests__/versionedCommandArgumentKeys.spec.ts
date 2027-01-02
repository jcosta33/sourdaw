import { describe, expect, it } from 'vitest';

import {
    type ClipSatelliteEntrySnapshot,
    type ClipSplitActionSnapshot,
    type ClipStateSnapshot,
    type RetiredTakeLaneSnapshot,
} from '#/modules/Arrangement/events';
import { type MidiClipDataActionSnapshot } from '#/modules/MIDI/events';

import { macroReplayPayloadResetByActionType } from '../../models/MacroReplayPayloadReset';
import { lowerSourceMacroAction } from '../macro/lowerSourceMacroAction';
import { validateVersionedCommandArguments } from '../versionedCommandArgumentKeys';

describe('versioned linked pattern replay arguments', () => {
    it('admits exact guarded audio-source aliases and rejects malformed owners or source fields', () => {
        const target = {
            trackId: 'track',
            trackKind: 'audio',
            activeAlternativeId: 'active',
            alternativeId: null,
            clipId: 'clip',
            before: {},
            after: { audioBufferId: 'replacement' },
        };
        expect(validateVersionedCommandArguments('relinkClipAudioSources', { targets: [target] })).toBe(true);
        expect(
            validateVersionedCommandArguments('relinkClipAudioSources', {
                targets: [
                    { ...target, alternativeId: 'inactive', before: { audioBufferId: 'missing', audioOffsetBeats: 2 } },
                ],
            })
        ).toBe(true);
        for (const invalid of [
            { ...target, clipId: 1 },
            { ...target, trackKind: 'bogus' },
            { ...target, before: { audioBufferId: 4 } },
            { ...target, after: { gain: 0.5 } },
        ]) {
            expect(validateVersionedCommandArguments('relinkClipAudioSources', { targets: [invalid] })).toBe(false);
        }
    });
    it('admits a pitch-commit inverse for a clip with or without a source file', () => {
        const payload = { clipId: 'clip', audioBufferId: 'source' };
        expect(validateVersionedCommandArguments('restoreClipFileId', { ...payload, fileId: 'source.wav' })).toBe(true);
        expect(validateVersionedCommandArguments('restoreClipFileId', { ...payload, fileId: null })).toBe(true);
        expect(validateVersionedCommandArguments('restoreClipFileId', { ...payload, fileId: 4 })).toBe(false);
        expect(validateVersionedCommandArguments('restoreClipFileId', payload)).toBe(false);
    });

    it('admits captured scratch pad section ids and rejects a non-array capture', () => {
        expect(validateVersionedCommandArguments('captureScratchPad', { sectionIds: ['pad-one', 'pad-two'] })).toBe(
            true
        );
        expect(validateVersionedCommandArguments('captureScratchPad', { sectionIds: 7 })).toBe(false);
    });

    it('admits the canonical creation identity and rejects a non-string identity', () => {
        const payload = {
            sourceClipId: 'source',
            targetTrackId: 'destination',
            startBeat: 19,
            targetClipId: 'instance',
        };
        expect(validateVersionedCommandArguments('createPatternInstance', payload)).toBe(true);
        expect(validateVersionedCommandArguments('createPatternInstance', { ...payload, targetClipId: 4 })).toBe(false);
    });

    it('admits exact absent, empty and false-valued link fields and rejects malformed presence claims', () => {
        const expected = { parentClipId: { present: false }, overrides: { present: false } };
        for (const overrides of [
            { present: false },
            { present: true, value: {} },
            { present: true, value: { notes: true, gain: false } },
        ]) {
            const payload = {
                clipId: 'instance',
                trackId: 'destination',
                expected,
                replacement: { parentClipId: { present: true, value: 'source' }, overrides },
            };
            expect(validateVersionedCommandArguments('restorePatternInstanceLink', structuredClone(payload))).toBe(
                true
            );
        }
        const payload = { clipId: 'instance', trackId: 'destination', expected, replacement: expected };
        expect(
            validateVersionedCommandArguments('restorePatternInstanceLink', {
                ...payload,
                replacement: { ...expected, overrides: { present: true } },
            })
        ).toBe(false);
        expect(
            validateVersionedCommandArguments('restorePatternInstanceLink', {
                ...payload,
                expected: { ...expected, parentClipId: { present: false, value: 'smuggled' } },
            })
        ).toBe(false);
        expect(
            validateVersionedCommandArguments('restorePatternInstanceLink', {
                ...payload,
                replacement: { ...expected, overrides: { present: true, value: { notes: 'yes' } } },
            })
        ).toBe(false);
        expect(
            validateVersionedCommandArguments('restorePatternInstanceLink', {
                ...payload,
                replacement: { ...expected, gain: 0 },
            })
        ).toBe(false);
    });
});

// The fixtures mirror the producer shapes `prepareClipSplit` writes — the undo's
// `replacement` carries `rightClip: null`, the right clip always carries the
// offset fields, and every snapshot carries both satellite entries and the
// automation-lane array — because a decode guard that omits what the producer
// always writes pins a shape reality never produces.
function makeClipSnapshot(id: string): ClipStateSnapshot {
    return {
        id,
        trackId: 't1',
        name: id,
        startBeat: 0,
        endBeat: 4,
        type: 'audio',
        audioOffsetBeats: 0,
        midiOffsetBeats: 0,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#000',
        locked: false,
        muted: false,
    };
}

const emptyMidi: MidiClipDataActionSnapshot = {
    notes: { present: false, value: [] },
    controlChanges: { present: false, value: [] },
    pitchBends: { present: false, value: [] },
};

function makeSnapshot(overrides: Partial<ClipSplitActionSnapshot> = {}): ClipSplitActionSnapshot {
    return {
        trackId: 't1',
        leftClip: makeClipSnapshot('c1'),
        rightClip: makeClipSnapshot('c2'),
        rightClipIndex: 1,
        sourceMidi: emptyMidi,
        rightMidi: emptyMidi,
        clipSatellites: [
            { clipId: 'c1', gainEnvelope: null, warpState: null },
            { clipId: 'c2', gainEnvelope: null, warpState: null },
        ],
        clipAutomationLanes: [],
        ...overrides,
    };
}

describe('versionedCommandArgumentKeys — restoreClipSplitState (#4521)', () => {
    it('decodes a payload carrying retiredTakeLanes, and a legacy payload without it', () => {
        const retiredTakeLanes: RetiredTakeLaneSnapshot[] = [
            {
                lane: { id: 'lane-1', trackId: 't1', takes: [], activeCompRegions: [] },
                laneIndex: 0,
                retiredTakeIds: ['take-1'],
            },
        ];
        const withField = {
            clipId: 'c1',
            rightClipId: 'c2',
            expected: makeSnapshot(),
            replacement: makeSnapshot({ rightClip: null }),
            retiredTakeLanes,
        };
        expect(validateVersionedCommandArguments('restoreClipSplitState', withField)).toBe(true);

        // Entries persisted before the field existed must still decode, or a
        // reload drops the split from history.
        const legacy = {
            clipId: 'c1',
            rightClipId: 'c2',
            expected: makeSnapshot(),
            replacement: makeSnapshot({ rightClip: null }),
        };
        expect(validateVersionedCommandArguments('restoreClipSplitState', legacy)).toBe(true);
    });

    it('validates a warp satellite carrying a pre-ADR stretch mode a previous build recorded', () => {
        // Envelopes recorded before the ADR 0024 retirement hold the legacy ids
        // their build's snapshots carried; the wire union must keep admitting
        // them or recovery refuses the whole continuation. The satellite store
        // decodes the id onto the canonical set at the write boundary — see the
        // clipSatelliteState spec.
        const legacyWarpSatellites: ClipSatelliteEntrySnapshot[] = [
            {
                clipId: 'c1',
                gainEnvelope: null,
                warpState: { enabled: true, markers: [], stretchMode: 'complex', originalTempo: 120 },
            },
            { clipId: 'c2', gainEnvelope: null, warpState: null },
        ];
        const legacyPayload = {
            clipId: 'c1',
            rightClipId: 'c2',
            expected: makeSnapshot({ clipSatellites: legacyWarpSatellites }),
            replacement: makeSnapshot({ rightClip: null, clipSatellites: legacyWarpSatellites }),
        };
        expect(validateVersionedCommandArguments('restoreClipSplitState', legacyPayload)).toBe(true);
    });
});

describe('versionedCommandArgumentKeys — dense array admission (#4938)', () => {
    it('preserves legacy device-state arguments and validates guarded captures', () => {
        const state = { version: 1, data: { value: 'next' } };
        const before = { version: 1, data: { value: 'prior' } };
        const payload = { deviceId: 'device', state };
        expect(validateVersionedCommandArguments('setDeviceState', payload)).toBe(true);
        expect(
            validateVersionedCommandArguments('setDeviceState', {
                ...payload,
                precondition: { trackId: 'track', version: 1, before },
            })
        ).toBe(true);
        expect(
            validateVersionedCommandArguments('setDeviceState', {
                ...payload,
                precondition: { trackId: 'track', version: 1, before: null },
            })
        ).toBe(true);
        expect(
            validateVersionedCommandArguments('setDeviceState', {
                ...payload,
                precondition: { trackId: 'track', version: 1 },
            })
        ).toBe(false);
        expect(
            validateVersionedCommandArguments('setDeviceState', {
                ...payload,
                precondition: { trackId: 'track', version: 1, before: { version: 1 } },
            })
        ).toBe(false);
    });

    it('retains guarded device-state expectations when lowering a recorded macro', () => {
        const legacy = {
            type: 'setDeviceState' as const,
            payload: { deviceId: 'device', state: { version: 1, data: {} } },
        };
        const guarded = {
            ...legacy,
            payload: { ...legacy.payload, precondition: { trackId: 'track', version: 1, before: null } },
        };
        for (const action of [legacy, guarded]) {
            expect(macroReplayPayloadResetByActionType.setDeviceState(action)).toEqual(action);
            expect(lowerSourceMacroAction(action, new Map())).toEqual(action);
        }
    });
    // Assigning past the end leaves the skipped indices as holes; Array.prototype.every
    // would visit only the populated slots and admit the array.
    it('refuses a marquee selection whose trackIds carry a hole', () => {
        const trackIds: string[] = ['t1'];
        trackIds[2] = 't3';
        expect(
            validateVersionedCommandArguments('setMarqueeSelection', {
                selection: { startBeat: 0, endBeat: 4, trackIds },
            })
        ).toBe(false);
        expect(
            validateVersionedCommandArguments('setMarqueeSelection', {
                selection: { startBeat: 0, endBeat: 4, trackIds: ['t1', 't2', 't3'] },
            })
        ).toBe(true);
    });

    it('refuses a device state whose json-safe payload array carries a hole', () => {
        const chunk: unknown[] = [{ gain: 1 }];
        chunk[2] = null;
        expect(
            validateVersionedCommandArguments('setDeviceState', {
                deviceId: 'device-1',
                state: { version: 1, data: { chunk } },
            })
        ).toBe(false);
        expect(
            validateVersionedCommandArguments('setDeviceState', {
                deviceId: 'device-1',
                state: { version: 1, data: { chunk: [{ gain: 1 }, null, null] } },
            })
        ).toBe(true);
    });

    // The outer chunk array is dense, so the matchesSchema array branch passes
    // it; the hole inside the nested json value is refused only by isJsonSafe's
    // own denseness gate.
    it('refuses a device state whose json-safe payload nests an array carrying a hole', () => {
        const inner: unknown[] = [1];
        inner[2] = 3;
        expect(
            validateVersionedCommandArguments('setDeviceState', {
                deviceId: 'device-1',
                state: { version: 1, data: { chunk: [inner] } },
            })
        ).toBe(false);
        expect(
            validateVersionedCommandArguments('setDeviceState', {
                deviceId: 'device-1',
                state: { version: 1, data: { chunk: [[1, 2, 3]] } },
            })
        ).toBe(true);
    });

    // Pins the pre-existing indexed refusal: a tuple hole always reads
    // undefined at its indexed position and no schema admits undefined. The
    // emitted tuple-branch denseness gate additionally guards prototype-chain
    // index masking, which every() alone would not.
    it('refuses a time-signature tuple carrying a hole through the indexed position read', () => {
        const expectedTimeSignature: number[] = [3];
        expectedTimeSignature.length = 2;
        expect(
            validateVersionedCommandArguments('automateSendRanges', {
                trackIds: ['t1'],
                busId: 'bus-1',
                sectionIds: ['s1'],
                tailBars: 1,
                targetLevelDb: -6,
                expectedTimeSignature,
            })
        ).toBe(false);
        expect(
            validateVersionedCommandArguments('automateSendRanges', {
                trackIds: ['t1'],
                busId: 'bus-1',
                sectionIds: ['s1'],
                tailBars: 1,
                targetLevelDb: -6,
                expectedTimeSignature: [3, 4],
            })
        ).toBe(true);
    });
});

describe('versioned removal replay preference', () => {
    it.each([{}, { ripple: false }, { ripple: true }])('admits absent or boolean captured choice %j', (choice) => {
        expect(validateVersionedCommandArguments('removeClip', { clipId: 'c1', ...choice })).toBe(true);
    });
    it.each([null, 0, 1, 'true', {}, []])('rejects invalid captured choice %j', (ripple) => {
        expect(validateVersionedCommandArguments('removeClip', { clipId: 'c1', ripple })).toBe(false);
    });
    it('rejects extra replay fields', () => {
        expect(validateVersionedCommandArguments('removeClip', { clipId: 'c1', ripple: true, unknown: true })).toBe(
            false
        );
    });
});

it('admits the published optional restoreClip slot contract without imposing domain integer policy', () => {
    const payload = {
        clipId: 'c1',
        trackId: 't1',
        clipSnapshot: { id: 'c1', trackId: 't1', startBeat: 0, endBeat: 4 },
        ripplePlan: null,
        midiNotesSnapshot: null,
        midiCcSnapshot: null,
        midiPitchBendSnapshot: null,
    };
    expect(validateVersionedCommandArguments('restoreClip', payload)).toBe(true);
    expect(validateVersionedCommandArguments('restoreClip', { ...payload, clipIndex: 0 })).toBe(true);
    expect(validateVersionedCommandArguments('restoreClip', { ...payload, clipIndex: 1.5 })).toBe(true);
    expect(validateVersionedCommandArguments('restoreClip', { ...payload, clipIndex: '0' })).toBe(false);
    expect(validateVersionedCommandArguments('restoreClip', { ...payload, clipIndex: 0, clipOrder: ['c1'] })).toBe(
        true
    );
    expect(validateVersionedCommandArguments('restoreClip', { ...payload, clipIndex: 0, clipOrder: [1] })).toBe(false);
});
describe('versionedCommandArgumentKeys — guarded solo replay (#5643)', () => {
    it('admits the expected solo state in persisted soloTrack arguments', () => {
        expect(
            validateVersionedCommandArguments('soloTrack', {
                trackId: 'track-a',
                soloed: true,
                expectedSoloed: false,
            })
        ).toBe(true);
        expect(
            validateVersionedCommandArguments('soloTrack', {
                trackId: 'track-a',
                soloed: true,
                expectedSoloed: 'false',
            })
        ).toBe(false);
    });
});

describe('Reverse optional beat alias capture', () => {
    const payload = { clipId: 'clip', expectedAudioBufferId: 'reversed', audioBufferId: 'original', name: 'Original' };
    it.each([{ present: false }, { present: true, value: 0 }, { present: true, value: 1.25 }])(
        'admits explicit captured optional state $present/$value',
        (audioOffsetBeatsCapture) => {
            expect(
                validateVersionedCommandArguments('restoreReversedClip', { ...payload, audioOffsetBeatsCapture })
            ).toBe(true);
        }
    );
    it.each([{ present: false, value: 1 }, { present: true }, { present: true, value: 'wrong' }, { present: 'false' }])(
        'refuses malformed captured optional state',
        (audioOffsetBeatsCapture) => {
            expect(
                validateVersionedCommandArguments('restoreReversedClip', { ...payload, audioOffsetBeatsCapture })
            ).toBe(false);
        }
    );
    it('keeps old omitted and explicit zero alias payloads readable', () => {
        expect(validateVersionedCommandArguments('restoreReversedClip', payload)).toBe(true);
        expect(validateVersionedCommandArguments('restoreReversedClip', { ...payload, audioOffsetBeats: 0 })).toBe(
            true
        );
    });
});

describe('stored automateParameterRange arguments', () => {
    // Stored before `barsBefore` joined the range forms: each carries the range as asked and the
    // beats the handler materialized, and must keep validating so a saved project replays.
    const stored = { trackId: 'track-1', parameterId: 'gain', deltaDb: -6, startBeat: 112, endBeat: 144 };

    it('admits every range form written before the bars-before form existed', () => {
        for (const range of [
            { section: 'second chorus' },
            { startBar: 29, endBar: 36 },
            { startBeat: 112, endBeat: 144 },
        ]) {
            expect(validateVersionedCommandArguments('automateParameterRange', { ...stored, range })).toBe(true);
        }
    });

    it('admits the bars-before form and refuses a count that is not a number', () => {
        const range = { section: 'second chorus', barsBefore: 4 };

        expect(validateVersionedCommandArguments('automateParameterRange', { ...stored, range })).toBe(true);
        expect(
            validateVersionedCommandArguments('automateParameterRange', {
                ...stored,
                range: { ...range, barsBefore: 'four' },
            })
        ).toBe(false);
    });
});

describe('versioned Loop Station Record arguments', () => {
    it('keeps slot-only Record payloads readable and admits optional numeric feedback', () => {
        const oldPayload = { slotId: 'loop-1' };
        expect(validateVersionedCommandArguments('toggleLoopRecord', oldPayload)).toBe(true);
        expect(validateVersionedCommandArguments('toggleLoopRecord', { ...oldPayload, feedback: 50 })).toBe(true);
        expect(validateVersionedCommandArguments('toggleLoopRecord', { ...oldPayload, feedback: '50' })).toBe(false);
        expect(validateVersionedCommandArguments('toggleLoopRecord', { feedback: 50 })).toBe(false);
    });

    it.each(['undo', 'redo'])('admits the %s history direction', (direction) => {
        expect(validateVersionedCommandArguments('toggleLoopRecord', { slotId: 'loop-1', direction })).toBe(true);
    });

    it.each([
        { slotId: 'loop-1', direction: 'undo', feedback: 50 },
        { slotId: 'loop-1', direction: 'redo', feedback: 0 },
        { slotId: 'loop-1', direction: 'reset' },
        { slotId: 'loop-1', direction: 1 },
        { slotId: 1, direction: 'undo' },
        { slotId: null, direction: 'redo' },
        { direction: 'undo' },
    ])('rejects malformed or mixed history arguments %j', (payload) => {
        expect(validateVersionedCommandArguments('toggleLoopRecord', payload)).toBe(false);
    });
});

describe('versioned Bacteria factory patch arguments', () => {
    const snapshot = { name: 'Init', deviceState: null, parameterValues: { mix: 0.25 } };
    const legacyPayload = {
        trackId: 'track-1',
        deviceId: 'bacteria-1',
        deviceIds: ['bacteria-1'],
        label: 'Load Bitcrush Cascade',
        before: snapshot,
        after: snapshot,
    };

    it('admits the field-scoped capture and a legacy capture that omits its scope', () => {
        expect(
            validateVersionedCommandArguments('setBacteriaFactoryPatch', {
                ...legacyPayload,
                deviceStateDataKeys: ['modAssignments'],
            })
        ).toBe(true);
        expect(validateVersionedCommandArguments('setBacteriaFactoryPatch', legacyPayload)).toBe(true);
    });

    it.each([
        ['a string scope', { ...legacyPayload, deviceStateDataKeys: 'modAssignments' }],
        ['a non-string scope member', { ...legacyPayload, deviceStateDataKeys: [1] }],
        ['an unlisted extra key', { ...legacyPayload, extra: true }],
    ])('rejects %s', (_name, payload) => {
        expect(validateVersionedCommandArguments('setBacteriaFactoryPatch', payload)).toBe(false);
    });
});

describe('versioned scratch pad and marker section snapshots', () => {
    const padSection = {
        id: 'pad-1',
        startBeat: 0,
        endBeat: 8,
        name: 'Verse',
        color: '#111111',
        order: 0,
    };
    const markerSection = {
        id: 'section-1',
        startBeat: 0,
        endBeat: 8,
        name: 'Intro',
        color: '#222222',
    };

    it('accepts full ScratchPadSection and ArrangementSection snapshots and minimal id-only snapshots', () => {
        expect(
            validateVersionedCommandArguments('restoreScratchPadState', {
                expectedSections: [padSection],
                replacementSections: [{ id: 'pad-1' }],
                expectedMarkerSections: [markerSection],
                replacementMarkerSections: [{ id: 'section-1' }],
            })
        ).toBe(true);
        expect(
            validateVersionedCommandArguments('commitScratchPad', {
                expectedSections: [padSection],
                expectedMarkerSections: [markerSection],
            })
        ).toBe(true);
        expect(
            validateVersionedCommandArguments('renameScratchPadSection', {
                sectionId: padSection.id,
                name: 'Hook',
                expectedSections: [padSection],
            })
        ).toBe(true);
    });

    it('rejects unknown extra keys on section snapshots', () => {
        expect(
            validateVersionedCommandArguments('restoreScratchPadState', {
                expectedSections: [{ ...padSection, extra: true }],
                replacementSections: [],
                expectedMarkerSections: [],
                replacementMarkerSections: [],
            })
        ).toBe(false);
        expect(
            validateVersionedCommandArguments('commitScratchPad', {
                expectedSections: [padSection],
                expectedMarkerSections: [{ ...markerSection, extra: true }],
            })
        ).toBe(false);
        expect(
            validateVersionedCommandArguments('renameScratchPadSection', {
                sectionId: padSection.id,
                name: 'Hook',
                expectedSections: [{ ...padSection, extra: true }],
            })
        ).toBe(false);
    });
});

describe('stored restoreTrack routing patch arguments', () => {
    const routingPatch = {
        trackId: 'survivor',
        expected: { outputId: 'master', sends: [] },
        replacement: { outputId: 'track-1', sends: [] },
    };
    const legacyPayload = {
        trackId: 'track-1',
        trackSnapshot: { id: 'track-1' },
        trackName: 'Track 1',
        trackKind: 'audio',
        trackGain: 0.8,
        trackParentId: null,
        trackIndex: 0,
        wasSelected: false,
        routingPatches: [routingPatch],
        automationLaneSnapshots: [],
        clipSatellites: [],
        midiNotesByClipId: {},
        midiCcByClipId: {},
        midiPitchBendByClipId: {},
        takeLaneSnapshots: [],
        sidechainRouteSnapshots: [],
        ownedModulatorSnapshots: [],
        incomingModulationMappingSnapshots: [],
    };

    it('admits a pre-MIDI-routing patch with the MIDI field absent on both sides', () => {
        expect(validateVersionedCommandArguments('restoreTrack', legacyPayload)).toBe(true);
    });

    it('still validates supplied MIDI route values', () => {
        for (const midiOutputTrackId of [null, 'destination']) {
            const payload = {
                ...legacyPayload,
                routingPatches: [
                    {
                        ...routingPatch,
                        expected: { ...routingPatch.expected, midiOutputTrackId },
                        replacement: { ...routingPatch.replacement, midiOutputTrackId },
                    },
                ],
            };
            expect(validateVersionedCommandArguments('restoreTrack', payload)).toBe(true);
        }
        for (const midiOutputTrackId of [42, true, {}, ['destination']]) {
            const payload = {
                ...legacyPayload,
                routingPatches: [
                    {
                        ...routingPatch,
                        expected: { ...routingPatch.expected, midiOutputTrackId },
                        replacement: { ...routingPatch.replacement, midiOutputTrackId },
                    },
                ],
            };
            expect(validateVersionedCommandArguments('restoreTrack', payload)).toBe(false);
        }
    });
});

describe('retired toggleNodeView command schema', () => {
    it('rejects retired toggleNodeView arguments', () => {
        expect(validateVersionedCommandArguments('toggleNodeView', {})).toBe(false);
    });
});
