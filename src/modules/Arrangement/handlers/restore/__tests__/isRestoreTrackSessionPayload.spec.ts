import { describe, expect, it } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';
import { type CommittedLoopSlot } from '#/utils/loopStationProjectData';

import { createTrack, type Clip } from '../../../models/Track';
import { isRestoreTrackSessionPayload, isRestoreTracksSessionPayload } from '../isRestoreTrackSessionPayload';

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
        color: '#4488cc',
        locked: false,
        muted: false,
    };
}

function makeRestorePayload(overrides: Partial<RestoreTrackPayload> = {}): RestoreTrackPayload {
    const trackId = overrides.trackId ?? 'track-1';
    const clipId = `clip-${trackId}`;
    const clip = makeClip(clipId, trackId);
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
    const notes = [{ id: `note-${trackId}`, pitch: 60, velocity: 100, startBeat: 0, duration: 1 }];
    return {
        trackId,
        trackSnapshot: track,
        trackName: track.name,
        trackKind: track.kind,
        trackGain: track.gain,
        trackParentId: track.parentId,
        trackIndex: 0,
        wasSelected: true,
        routingPatches: [],
        automationLaneSnapshots: [],
        clipSatellites: [],
        midiNotesByClipId: { [clipId]: notes },
        midiCcByClipId: {},
        midiPitchBendByClipId: {},
        takeLaneSnapshots: [],
        sidechainRouteSnapshots: [],
        ownedModulatorSnapshots: [],
        incomingModulationMappingSnapshots: [],
        ...overrides,
    };
}

function makeLoopSlot(trackId: string): CommittedLoopSlot {
    return {
        id: `loop-${trackId}`,
        trackId,
        row: 0,
        column: 1,
        lengthBeats: 4,
        audioBufferId: `pcm-${trackId}`,
        layers: [
            {
                id: `pcm-${trackId}`,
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
}

function makeAudioTrackRestorePayload(overrides: Partial<RestoreTrackPayload> = {}): RestoreTrackPayload {
    const trackId = overrides.trackId ?? 'track-audio';
    const track = createTrack({
        id: trackId,
        name: 'Loop Track',
        kind: 'audio',
        initialAlternativeId: `alt-${trackId}`,
        withoutDefaultDevice: true,
    });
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
        ...overrides,
    };
}

describe('isRestoreTrackSessionPayload', () => {
    it('accepts a valid payload and preserves clipless/orphan take lanes (#7733)', () => {
        const orphanTakeLane = {
            id: 'take-lane-1',
            trackId: 'track-1',
            takes: [
                {
                    id: 'take-orphan',
                    clipId: 'deleted-clip-id',
                    name: 'Orphan Take',
                    startBeat: 0,
                    endBeat: 4,
                    selected: false,
                },
            ],
            activeCompRegions: [],
        };
        const payload = makeRestorePayload({
            takeLaneSnapshots: [orphanTakeLane],
            sidechainRouteSnapshots: [
                {
                    id: 'sc-1',
                    sourceTrackId: 'track-1',
                    targetTrackId: 'track-2',
                    targetDeviceId: 'comp-1',
                    targetParameterId: 'threshold',
                    gain: 0.75,
                    tap: 'pre-fader',
                },
            ],
            ownedModulatorSnapshots: [
                {
                    id: 'mod-1',
                    name: 'LFO 1',
                    trackId: 'track-1',
                    kind: 'lfo',
                    config: { kind: 'lfo', waveform: 'sine', rate: 2, sync: true, phase: 0, depth: 0.5 },
                    mappings: [
                        { targetTrackId: 'track-2', targetDeviceId: 'dev-2', targetParamId: 'cutoff', amount: 0.25 },
                    ],
                    enabled: true,
                },
            ],
            incomingModulationMappingSnapshots: [
                {
                    modulatorId: 'mod-other',
                    mapping: {
                        targetTrackId: 'track-1',
                        targetDeviceId: 'dev-1',
                        targetParamId: 'gain',
                        amount: 0.5,
                    },
                    targetOrder: [{ targetTrackId: 'track-1', targetDeviceId: 'dev-1', targetParamId: 'gain' }],
                },
            ],
            listOrder: {
                trackIds: ['track-1', 'track-2'],
                automationLaneIds: [],
                takeLaneIds: ['take-lane-1'],
                sidechainRouteIds: ['sc-1'],
                modulatorIds: ['mod-1', 'mod-other'],
            },
        });

        expect(isRestoreTrackSessionPayload(payload)).toBe(true);
    });

    it('accepts a valid audio track payload carrying its own valid committed loop slots', () => {
        const payload = makeAudioTrackRestorePayload({
            committedLoopSlots: [makeLoopSlot('track-audio')],
        });

        expect(isRestoreTrackSessionPayload(payload)).toBe(true);
    });

    it('rejects committed loop slots that are foreign, non-audio, or otherwise invalid', () => {
        expect(
            isRestoreTrackSessionPayload(
                makeAudioTrackRestorePayload({ committedLoopSlots: [makeLoopSlot('track-other')] })
            )
        ).toBe(false);
        expect(
            isRestoreTrackSessionPayload(makeRestorePayload({ committedLoopSlots: [makeLoopSlot('track-1')] }))
        ).toBe(false);
        expect(
            isRestoreTrackSessionPayload(
                makeAudioTrackRestorePayload({
                    committedLoopSlots: [{ ...makeLoopSlot('track-audio'), layers: [] }],
                })
            )
        ).toBe(false);
    });

    it('rejects master kind, unknown keys, and mismatched scalar mirrors', () => {
        const master = createTrack({ id: 'master', name: 'Master', kind: 'master' });
        expect(
            isRestoreTrackSessionPayload(
                makeRestorePayload({
                    trackId: 'master',
                    trackSnapshot: master,
                    trackName: master.name,
                    trackKind: 'master',
                    midiNotesByClipId: {},
                })
            )
        ).toBe(false);

        const base = makeRestorePayload();
        expect(isRestoreTrackSessionPayload({ ...base, extra: true })).toBe(false);
        expect(isRestoreTrackSessionPayload({ ...base, trackName: 'Wrong' })).toBe(false);
        expect(isRestoreTrackSessionPayload({ ...base, trackGain: 0.1 })).toBe(false);
        expect(isRestoreTrackSessionPayload({ ...base, trackParentId: 'folder-x' })).toBe(false);
        expect(isRestoreTrackSessionPayload({ ...base, trackIndex: -1 })).toBe(false);
    });

    it('accepts legacy and MIDI-bearing routing patch state and rejects malformed MIDI routes', () => {
        const legacy = makeRestorePayload({
            routingPatches: [
                {
                    trackId: 'track-2',
                    expected: { outputId: 'master', sends: [] },
                    replacement: { outputId: 'track-1', sends: [] },
                },
            ],
        });
        expect(isRestoreTrackSessionPayload(legacy)).toBe(true);

        const midi = makeRestorePayload({
            routingPatches: [
                {
                    trackId: 'track-2',
                    expected: { outputId: 'master', sends: [], midiOutputTrackId: null },
                    replacement: { outputId: 'master', sends: [], midiOutputTrackId: 'track-1' },
                },
            ],
        });
        expect(isRestoreTrackSessionPayload(midi)).toBe(true);

        const base = makeRestorePayload();
        for (const midiOutputTrackId of [42, true, {}, ['track-1']]) {
            expect(
                isRestoreTrackSessionPayload({
                    ...base,
                    routingPatches: [
                        {
                            trackId: 'track-2',
                            expected: { outputId: 'master', sends: [], midiOutputTrackId: null },
                            replacement: { outputId: 'master', sends: [], midiOutputTrackId },
                        },
                    ],
                })
            ).toBe(false);
        }
    });

    it('rejects invalid routing patches, foreign MIDI/satellites, and empty satellites', () => {
        expect(
            isRestoreTrackSessionPayload(
                makeRestorePayload({
                    routingPatches: [
                        {
                            trackId: 'track-2',
                            expected: { outputId: 'master', sends: [] },
                            replacement: { outputId: 'master', sends: [] },
                        },
                    ],
                })
            )
        ).toBe(false);

        expect(
            isRestoreTrackSessionPayload(
                makeRestorePayload({
                    midiNotesByClipId: { 'foreign-clip': [] },
                })
            )
        ).toBe(false);

        expect(
            isRestoreTrackSessionPayload(
                makeRestorePayload({
                    clipSatellites: [{ clipId: 'clip-track-1', gainEnvelope: null, warpState: null }],
                })
            )
        ).toBe(false);
    });

    it('rejects invalid modulators, sidechain routes, batchRestoreTracks, and listOrder', () => {
        expect(
            isRestoreTrackSessionPayload(
                makeRestorePayload({
                    sidechainRouteSnapshots: [
                        {
                            id: 'sc-1',
                            sourceTrackId: 'track-2',
                            targetTrackId: 'track-3',
                            targetDeviceId: 'comp-1',
                            targetParameterId: 'threshold',
                            gain: 1,
                            tap: 'pre-fader',
                        },
                    ],
                })
            )
        ).toBe(false);

        expect(
            isRestoreTrackSessionPayload(
                makeRestorePayload({
                    sidechainRouteSnapshots: [
                        {
                            id: 'sc-1',
                            sourceTrackId: 'track-1',
                            targetTrackId: 'track-2',
                            targetDeviceId: 'comp-1',
                            targetParameterId: 'threshold',
                            gain: 1,
                            tap: 'bogus' as never,
                        },
                    ],
                })
            )
        ).toBe(false);

        expect(
            isRestoreTrackSessionPayload(
                makeRestorePayload({
                    ownedModulatorSnapshots: [
                        {
                            id: 'mod-1',
                            name: 'Step',
                            trackId: 'track-1',
                            kind: 'step',
                            config: { kind: 'lfo', waveform: 'sine', rate: 1, sync: false, phase: 0, depth: 1 },
                            mappings: [],
                            enabled: true,
                        },
                    ],
                })
            )
        ).toBe(false);

        expect(
            isRestoreTrackSessionPayload(
                makeRestorePayload({
                    ownedModulatorSnapshots: [
                        {
                            id: 'mod-1',
                            name: 'LFO',
                            trackId: 'track-1',
                            kind: 'lfo',
                            config: { kind: 'lfo', waveform: 'sine', rate: 1, sync: false, phase: 0, depth: 1 },
                            mappings: [],
                            enabled: true,
                        },
                    ],
                    incomingModulationMappingSnapshots: [
                        {
                            modulatorId: 'mod-1',
                            mapping: {
                                targetTrackId: 'track-1',
                                targetDeviceId: 'dev-1',
                                targetParamId: 'gain',
                                amount: 0.5,
                            },
                        },
                    ],
                })
            )
        ).toBe(false);

        expect(
            isRestoreTrackSessionPayload(
                makeRestorePayload({
                    batchRestoreTracks: [{ trackId: 'track-1', trackIndex: 0 }],
                })
            )
        ).toBe(false);

        expect(
            isRestoreTrackSessionPayload(
                makeRestorePayload({
                    incomingModulationMappingSnapshots: [
                        {
                            modulatorId: 'mod-dup',
                            mapping: {
                                targetTrackId: 'track-1',
                                targetDeviceId: 'dev-1',
                                targetParamId: 'gain',
                                amount: 0.5,
                            },
                        },
                        {
                            modulatorId: 'mod-dup',
                            mapping: {
                                targetTrackId: 'track-1',
                                targetDeviceId: 'dev-1',
                                targetParamId: 'gain',
                                amount: 0.25,
                            },
                        },
                    ],
                })
            )
        ).toBe(false);

        expect(
            isRestoreTrackSessionPayload(
                makeRestorePayload({
                    batchRestoreTracks: [{ trackId: 'track-2', trackIndex: 1 }],
                })
            )
        ).toBe(false);

        expect(
            isRestoreTrackSessionPayload(
                makeRestorePayload({
                    listOrder: {
                        trackIds: ['track-other'],
                        automationLaneIds: [],
                        takeLaneIds: [],
                        sidechainRouteIds: [],
                        modulatorIds: [],
                    },
                })
            )
        ).toBe(false);
    });
});

describe('isRestoreTracksSessionPayload', () => {
    it('allows shared sidechain route IDs across two mutually connected tracks', () => {
        const sharedRoute = {
            id: 'sc-shared',
            sourceTrackId: 'track-a',
            targetTrackId: 'track-b',
            targetDeviceId: 'comp-b',
            targetParameterId: 'threshold',
            gain: 1,
            tap: 'pre-fader' as const,
        };
        const restoreA = makeRestorePayload({
            trackId: 'track-a',
            trackIndex: 0,
            sidechainRouteSnapshots: [sharedRoute],
        });
        const restoreB = makeRestorePayload({
            trackId: 'track-b',
            trackIndex: 1,
            sidechainRouteSnapshots: [sharedRoute],
        });

        expect(isRestoreTracksSessionPayload({ restores: [restoreA, restoreB] })).toBe(true);

        const conflictingRoute = { ...sharedRoute, gain: 0.25 };
        expect(
            isRestoreTracksSessionPayload({
                restores: [restoreA, { ...restoreB, sidechainRouteSnapshots: [conflictingRoute] }],
            })
        ).toBe(false);

        expect(
            isRestoreTracksSessionPayload({
                restores: [
                    makeRestorePayload({ trackId: 'track-idx-1', trackIndex: 2 }),
                    makeRestorePayload({ trackId: 'track-idx-2', trackIndex: 2 }),
                ],
            })
        ).toBe(false);
    });

    it('rejects empty restores, extra keys, and duplicate track or clip IDs across restores', () => {
        const restoreA = makeRestorePayload({ trackId: 'track-a', trackIndex: 0 });
        expect(isRestoreTracksSessionPayload({ restores: [] })).toBe(false);
        expect(isRestoreTracksSessionPayload({ restores: [restoreA], extra: 1 })).toBe(false);
        expect(isRestoreTracksSessionPayload({ restores: [restoreA, restoreA] })).toBe(false);

        const sharedClip = makeClip('shared-clip', 'track-b');
        const trackB = {
            ...createTrack({
                id: 'track-b',
                name: 'Track B',
                kind: 'midi',
                initialAlternativeId: 'alt-b',
                withoutDefaultDevice: true,
            }),
            clips: [sharedClip],
            alternatives: [{ id: 'alt-b', name: 'Alternative 1', clips: [sharedClip] }],
        };
        const trackA = {
            ...createTrack({
                id: 'track-a',
                name: 'Track A',
                kind: 'midi',
                initialAlternativeId: 'alt-a',
                withoutDefaultDevice: true,
            }),
            clips: [makeClip('shared-clip', 'track-a')],
            alternatives: [{ id: 'alt-a', name: 'Alternative 1', clips: [makeClip('shared-clip', 'track-a')] }],
        };
        const restoreAWithSharedClip = makeRestorePayload({
            trackId: 'track-a',
            trackSnapshot: trackA,
            midiNotesByClipId: {},
        });
        const restoreBWithSharedClip = makeRestorePayload({
            trackId: 'track-b',
            trackSnapshot: trackB,
            midiNotesByClipId: {},
        });

        expect(isRestoreTracksSessionPayload({ restores: [restoreAWithSharedClip, restoreBWithSharedClip] })).toBe(
            false
        );
    });
});
