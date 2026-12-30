import { describe, expect, it } from 'vitest';

import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';
import { type CommittedLoopSlot } from '#/utils/loopStationProjectData';

import { createTrack, type Clip } from '../../../models/Track';
import {
    isCreateBusSessionEntry,
    isDuplicateTrackSessionEntry,
    isRemoveTrackSessionEntry,
} from '../isTrackLifecycleSessionEntry';

type RestoreTrackPayload = Extract<AppAction, { type: 'restoreTrack' }>['payload'];

function makeClip(id: string, trackId: string): Clip {
    return {
        id,
        trackId,
        name: id,
        startBeat: 0,
        endBeat: 4,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#2277aa',
        locked: false,
        muted: false,
    };
}

function makeTrackRestore(trackId: string, overrides: Partial<RestoreTrackPayload> = {}): RestoreTrackPayload {
    const clip = makeClip(`clip-${trackId}`, trackId);
    const track = {
        ...createTrack({
            id: trackId,
            name: 'Keys',
            kind: 'midi',
            initialAlternativeId: `alt-${trackId}`,
            withoutDefaultDevice: true,
        }),
        clips: [clip],
        alternatives: [{ id: `alt-${trackId}`, name: 'Alternative 1', clips: [clip] }],
    };
    const notes = [{ id: `n-${trackId}`, pitch: 60, velocity: 100, startBeat: 0, duration: 1 }];
    return {
        trackId,
        trackSnapshot: track,
        trackName: track.name,
        trackKind: track.kind,
        trackGain: track.gain,
        trackParentId: track.parentId,
        trackIndex: 0,
        wasSelected: false,
        routingPatches: [],
        automationLaneSnapshots: [],
        clipSatellites: [],
        midiNotesByClipId: { [clip.id]: notes },
        midiCcByClipId: {},
        midiPitchBendByClipId: {},
        takeLaneSnapshots: [],
        sidechainRouteSnapshots: [],
        ownedModulatorSnapshots: [],
        incomingModulationMappingSnapshots: [],
        ...overrides,
    };
}

function makeAudioLoopRestore(trackId: string): RestoreTrackPayload {
    const track = createTrack({
        id: trackId,
        name: 'Loops',
        kind: 'audio',
        initialAlternativeId: `alt-${trackId}`,
        withoutDefaultDevice: true,
    });
    const loop: CommittedLoopSlot = {
        id: 'loop-1',
        trackId,
        row: 0,
        column: 1,
        lengthBeats: 4,
        audioBufferId: 'pcm-loop-1',
        layers: [
            {
                id: 'pcm-loop-1',
                layerIndex: 0,
                recordedAt: '2026-12-10T12:00:00.000Z',
                muted: false,
                volume: 1,
            },
        ],
        volume: 1,
        quantize: false,
        fadeBeats: 0.25,
    };
    return {
        trackId,
        trackSnapshot: track,
        trackName: track.name,
        trackKind: track.kind,
        trackGain: track.gain,
        trackParentId: track.parentId,
        trackIndex: 0,
        wasSelected: false,
        routingPatches: [],
        automationLaneSnapshots: [],
        clipSatellites: [],
        midiNotesByClipId: {},
        midiCcByClipId: {},
        midiPitchBendByClipId: {},
        takeLaneSnapshots: [],
        sidechainRouteSnapshots: [],
        ownedModulatorSnapshots: [],
        incomingModulationMappingSnapshots: [],
        committedLoopSlots: [loop],
    };
}

describe('isRemoveTrackSessionEntry', () => {
    it('accepts a valid removeTrack entry with matching guards and routing patch direction', () => {
        const restore = makeTrackRestore('track-1', {
            routingPatches: [
                {
                    trackId: 'track-2',
                    expected: { outputId: 'master', sends: [] },
                    replacement: { outputId: 'track-1', sends: [] },
                },
            ],
        });
        const entry: HandlerSessionActionEntry = {
            action: {
                type: 'removeTrack',
                payload: {
                    trackId: 'track-1',
                    expectedKind: 'midi',
                    expectedMuted: false,
                    expectedClipIds: ['clip-track-1'],
                    expectedAlternativeClipIds: ['clip-track-1'],
                    expectedVcaGroupId: null,
                },
            },
            inverseAction: { type: 'restoreTrack', payload: restore },
        };

        expect(isRemoveTrackSessionEntry(entry)).toBe(true);
    });

    it('accepts an audio track removal entry whose inverse restores committed loop slots', () => {
        const entry: HandlerSessionActionEntry = {
            action: {
                type: 'removeTrack',
                payload: { trackId: 'track-loops', expectedKind: 'audio' },
            },
            inverseAction: { type: 'restoreTrack', payload: makeAudioLoopRestore('track-loops') },
        };

        expect(isRemoveTrackSessionEntry(entry)).toBe(true);
    });

    it('accepts a routing patch whose only restored reference is the removed MIDI destination', () => {
        const restore = makeTrackRestore('track-1', {
            routingPatches: [
                {
                    trackId: 'track-2',
                    expected: { outputId: 'master', sends: [], midiOutputTrackId: null },
                    replacement: { outputId: 'master', sends: [], midiOutputTrackId: 'track-1' },
                },
            ],
        });
        const entry: HandlerSessionActionEntry = {
            action: {
                type: 'removeTrack',
                payload: {
                    trackId: 'track-1',
                    expectedKind: 'midi',
                    expectedMuted: false,
                    expectedClipIds: ['clip-track-1'],
                    expectedAlternativeClipIds: ['clip-track-1'],
                    expectedVcaGroupId: null,
                },
            },
            inverseAction: { type: 'restoreTrack', payload: restore },
        };

        expect(isRemoveTrackSessionEntry(entry)).toBe(true);
    });

    it('rejects mismatched guards, master expectedKind, extra keys, and inverted routing patches', () => {
        const restore = makeTrackRestore('track-1', {
            routingPatches: [
                {
                    trackId: 'track-2',
                    expected: { outputId: 'track-1', sends: [] },
                    replacement: { outputId: 'master', sends: [] },
                },
            ],
        });
        expect(
            isRemoveTrackSessionEntry({
                action: { type: 'removeTrack', payload: { trackId: 'track-1' } },
                inverseAction: { type: 'restoreTrack', payload: restore },
            })
        ).toBe(false);

        const cleanRestore = makeTrackRestore('track-1');
        expect(
            isRemoveTrackSessionEntry({
                action: { type: 'removeTrack', payload: { trackId: 'track-1', expectedKind: 'audio' } },
                inverseAction: { type: 'restoreTrack', payload: cleanRestore },
            })
        ).toBe(false);
        expect(
            isRemoveTrackSessionEntry({
                action: { type: 'removeTrack', payload: { trackId: 'track-1', expectedMuted: true } },
                inverseAction: { type: 'restoreTrack', payload: cleanRestore },
            })
        ).toBe(false);
        expect(
            isRemoveTrackSessionEntry({
                action: { type: 'removeTrack', payload: { trackId: 'track-1', expectedClipIds: ['wrong'] } },
                inverseAction: { type: 'restoreTrack', payload: cleanRestore },
            })
        ).toBe(false);
        expect(
            isRemoveTrackSessionEntry({
                action: { type: 'removeTrack', payload: { trackId: 'track-1', expectedVcaGroupId: 'vca-1' } },
                inverseAction: { type: 'restoreTrack', payload: cleanRestore },
            })
        ).toBe(false);

        expect(
            isRemoveTrackSessionEntry({
                action: { type: 'removeTrack', payload: { trackId: 'track-1' } },
                inverseAction: {
                    type: 'restoreTrack',
                    payload: {
                        ...restore,
                        batchRestoreTracks: [
                            { trackId: 'track-1', trackIndex: 0 },
                            { trackId: 'track-2', trackIndex: 1 },
                        ],
                    },
                },
            })
        ).toBe(false);
    });
});

describe('isDuplicateTrackSessionEntry', () => {
    function makeValidDuplicateEntry(): HandlerSessionActionEntry {
        const restore = makeTrackRestore('track-dup');
        const clipId = 'clip-track-dup';
        const midiByClipIdJson = JSON.stringify({
            [clipId]: {
                notes: { present: true, value: restore.midiNotesByClipId[clipId] },
                cc: { present: false, value: [] },
                pitchBends: { present: false, value: [] },
                migrated: false,
            },
        });
        return {
            action: {
                type: 'duplicateTrack',
                payload: { trackId: 'track-src', targetTrackId: 'track-dup', select: false },
            },
            inverseAction: {
                type: 'discardCreatedTrack',
                payload: {
                    trackId: 'track-dup',
                    generatedMidiStateGuard: {
                        entityJson: JSON.stringify(restore.trackSnapshot),
                        midiByClipIdJson,
                        clipAutomationLanesJson: '[]',
                    },
                },
            },
            redoAction: { type: 'restoreTracks', payload: { restores: [restore] } },
        };
    }

    it('accepts a consistent duplicateTrack entry', () => {
        expect(isDuplicateTrackSessionEntry(makeValidDuplicateEntry())).toBe(true);
    });

    it('rejects a tampered active-alternative copy holding a foreign clip', () => {
        const valid = makeValidDuplicateEntry();
        const ownClip = makeClip('clip-track-dup', 'track-dup');
        const foreignClip = makeClip('foreign-clip', 'track-dup');
        const tamperedTrack = {
            ...createTrack({
                id: 'track-dup',
                name: 'Keys',
                kind: 'midi',
                initialAlternativeId: 'alt-track-dup',
                withoutDefaultDevice: true,
            }),
            clips: [ownClip],
            alternatives: [{ id: 'alt-track-dup', name: 'Alternative 1', clips: [foreignClip] }],
        };
        const restore = makeTrackRestore('track-dup', { trackSnapshot: tamperedTrack });
        const validInverse = valid.inverseAction?.payload as {
            generatedMidiStateGuard: { midiByClipIdJson: string };
        };
        expect(
            isDuplicateTrackSessionEntry({
                ...valid,
                inverseAction: {
                    type: 'discardCreatedTrack',
                    payload: {
                        trackId: 'track-dup',
                        generatedMidiStateGuard: {
                            entityJson: JSON.stringify(tamperedTrack),
                            midiByClipIdJson: validInverse.generatedMidiStateGuard.midiByClipIdJson,
                            clipAutomationLanesJson: '[]',
                        },
                    },
                },
                redoAction: { type: 'restoreTracks', payload: { restores: [restore] } },
            })
        ).toBe(false);
    });

    it('rejects self-duplication, mismatched redo entity, and mismatched midi guard', () => {
        const valid = makeValidDuplicateEntry();
        expect(
            isDuplicateTrackSessionEntry({
                ...valid,
                action: { type: 'duplicateTrack', payload: { trackId: 'track-dup', targetTrackId: 'track-dup' } },
            })
        ).toBe(false);

        const inversePayload = valid.inverseAction?.payload as {
            trackId: string;
            generatedMidiStateGuard: { entityJson: string; midiByClipIdJson: string; clipAutomationLanesJson: string };
        };
        expect(
            isDuplicateTrackSessionEntry({
                ...valid,
                inverseAction: {
                    type: 'discardCreatedTrack',
                    payload: {
                        ...inversePayload,
                        generatedMidiStateGuard: {
                            ...inversePayload.generatedMidiStateGuard,
                            midiByClipIdJson: '{}',
                        },
                    },
                },
            })
        ).toBe(false);

        expect(
            isDuplicateTrackSessionEntry({
                ...valid,
                inverseAction: {
                    type: 'discardCreatedTrack',
                    payload: {
                        ...inversePayload,
                        generatedMidiStateGuard: {
                            ...inversePayload.generatedMidiStateGuard,
                            clipAutomationLanesJson: '[{"bad":true}]',
                        },
                    },
                },
            })
        ).toBe(false);
    });
});

describe('isCreateBusSessionEntry', () => {
    function makeValidBusEntry(initialGain?: number): HandlerSessionActionEntry {
        const bus = createTrack({
            id: 'bus-1',
            name: 'Reverb',
            kind: 'bus',
            color: '#ff6600',
            gain: initialGain ?? 0.8,
            initialAlternativeId: 'alt-bus-1',
        });
        const actionPayload: {
            name: string;
            busId: string;
            color: string;
            initialAlternativeId: string;
            initialGain?: number;
        } = {
            name: 'Reverb',
            busId: 'bus-1',
            color: '#ff6600',
            initialAlternativeId: 'alt-bus-1',
        };
        if (initialGain !== undefined) {
            actionPayload.initialGain = initialGain;
        }
        return {
            action: { type: 'createBus', payload: actionPayload },
            inverseAction: {
                type: 'discardCreatedTrack',
                payload: {
                    trackId: 'bus-1',
                    generatedMidiStateGuard: {
                        entityJson: JSON.stringify(bus),
                        midiByClipIdJson: '{}',
                    },
                },
            },
        };
    }

    it('accepts createBus entries with default and explicit initialGain', () => {
        expect(isCreateBusSessionEntry(makeValidBusEntry())).toBe(true);
        expect(isCreateBusSessionEntry(makeValidBusEntry(0.5))).toBe(true);
    });

    it('rejects mismatched gain, non-empty midi guard, non-bus kind, and missing color', () => {
        const entry = makeValidBusEntry(0.5);
        expect(
            isCreateBusSessionEntry({
                ...entry,
                action: {
                    type: 'createBus',
                    payload: {
                        name: 'Reverb',
                        busId: 'bus-1',
                        color: '#ff6600',
                        initialAlternativeId: 'alt-bus-1',
                        initialGain: 0.9,
                    },
                },
            })
        ).toBe(false);

        const inversePayload = entry.inverseAction?.payload as {
            trackId: string;
            generatedMidiStateGuard: { entityJson: string; midiByClipIdJson: string };
        };
        expect(
            isCreateBusSessionEntry({
                ...entry,
                inverseAction: {
                    type: 'discardCreatedTrack',
                    payload: {
                        ...inversePayload,
                        generatedMidiStateGuard: {
                            ...inversePayload.generatedMidiStateGuard,
                            midiByClipIdJson: '{"c1":{}}',
                        },
                    },
                },
            })
        ).toBe(false);

        const forgedBus = createTrack({
            id: 'bus-1',
            name: 'Reverb',
            kind: 'bus',
            color: '#ff6600',
            gain: 0.5,
            initialAlternativeId: 'alt-bus-1',
        });
        forgedBus.devices = [
            { id: 'dev-forged', name: 'EQ', type: 'builtin-eq', bypassed: false, parameterValues: {} },
        ];
        expect(
            isCreateBusSessionEntry({
                ...entry,
                inverseAction: {
                    type: 'discardCreatedTrack',
                    payload: {
                        trackId: 'bus-1',
                        generatedMidiStateGuard: { entityJson: JSON.stringify(forgedBus), midiByClipIdJson: '{}' },
                    },
                },
            })
        ).toBe(false);

        const monitoredBus = createTrack({
            id: 'bus-1',
            name: 'Reverb',
            kind: 'bus',
            color: '#ff6600',
            gain: 0.5,
            initialAlternativeId: 'alt-bus-1',
        });
        monitoredBus.inputMonitoring = 'on';
        expect(
            isCreateBusSessionEntry({
                ...entry,
                inverseAction: {
                    type: 'discardCreatedTrack',
                    payload: {
                        trackId: 'bus-1',
                        generatedMidiStateGuard: {
                            entityJson: JSON.stringify(monitoredBus),
                            midiByClipIdJson: '{}',
                        },
                    },
                },
            })
        ).toBe(false);

        const audioTrack = createTrack({
            id: 'bus-1',
            name: 'Reverb',
            kind: 'audio',
            color: '#ff6600',
            gain: 0.5,
            initialAlternativeId: 'alt-bus-1',
        });
        expect(
            isCreateBusSessionEntry({
                ...entry,
                inverseAction: {
                    type: 'discardCreatedTrack',
                    payload: {
                        trackId: 'bus-1',
                        generatedMidiStateGuard: {
                            entityJson: JSON.stringify(audioTrack),
                            midiByClipIdJson: '{}',
                        },
                    },
                },
            })
        ).toBe(false);
    });
});
