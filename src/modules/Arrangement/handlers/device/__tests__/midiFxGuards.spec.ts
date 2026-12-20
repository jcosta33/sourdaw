import { beforeEach, describe, expect, it } from 'vitest';

import { type MidiClipDataActionSnapshot } from '#/modules/MIDI/events';
import { type AppAction, type HandlerValidationContext } from '#/utils/handlerContract';

import { type ClipStateSnapshot } from '../../../events/arrangementClipStateSnapshots';
import { type Track, trackStore } from '../../../stores/trackStore';
import { findTargetMidiFx, hasMidiFxIdCollision, isSameMidiFxSnapshot, isValidMidiFxSnapshot } from '../midiFxGuards';

const baseTrack: Track = {
    id: 'track-1',
    name: 'Track 1',
    kind: 'midi',
    muted: false,
    soloed: false,
    armed: false,
    gain: 0.8,
    pan: 0,
    color: '#ff0000',
    clips: [],
    devices: [],
    midiFx: [],
    sends: [],
    frozen: false,
    freezeState: { status: 'unfrozen' },
    parentId: null,
    collapsed: false,
    inputMonitoring: 'auto',
    hidden: false,
    disabled: false,
    height: 80,
    outputId: 'master',
    automationMode: 'read',
    groupId: null,
    soloSafe: false,
    notes: '',
    inputId: null,
    activeAlternativeId: 'alt-1',
    alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
    vcaGroupId: null,
    midiOutputTrackId: null,
    followChordTrack: false,
};

function makeClipSnapshot(id: string, trackId = 'track-1'): ClipStateSnapshot {
    return {
        id,
        trackId,
        name: `Clip ${id}`,
        startBeat: 0,
        endBeat: 4,
        type: 'midi',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#00ff00',
        locked: false,
        muted: false,
    };
}

const emptyMidiData: MidiClipDataActionSnapshot = {
    notes: { present: false, value: [] },
    controlChanges: { present: false, value: [] },
    pitchBends: { present: false, value: [] },
};

function makeSplitSnapshot(clipId: string, rightClipId: string | null) {
    return {
        trackId: 'track-1',
        leftClip: makeClipSnapshot(clipId),
        rightClip: rightClipId ? makeClipSnapshot(rightClipId) : null,
        rightClipIndex: 1,
        sourceMidi: emptyMidiData,
        rightMidi: emptyMidiData,
    };
}

function makeGlueSnapshot(clips: readonly ClipStateSnapshot[]) {
    return {
        trackId: 'track-1',
        clips,
        clipOrder: clips.map((clip) => clip.id),
        midi: { clips: [], migratedAbsoluteNoteClipIds: { present: false, value: [] } },
        clipSatellites: [],
        clipAutomationLanes: [],
    };
}

function makeRestoreTrackPayload(trackId: string, trackSnapshot: Partial<Track> & { id: string }) {
    return {
        trackId,
        trackSnapshot,
        trackName: trackSnapshot.name ?? 'Restored',
        trackKind: trackSnapshot.kind ?? ('midi' as const),
        trackGain: 0.8,
        trackParentId: null,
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
    };
}

function collisionContext(priorActions: readonly AppAction[]): HandlerValidationContext {
    return {
        actions: [
            ...priorActions,
            { type: 'addMidiFx', payload: { trackId: 'track-1', fxType: 'arp', fxId: 'candidate' } },
        ],
        actionIndex: priorActions.length,
    };
}

describe('midiFxGuards', () => {
    beforeEach(() => {
        trackStore.set({
            tracks: [baseTrack],
            selectedTrackId: 'track-1',
            ghostClips: [],
        });
    });

    it('detects collisions across clip create, duplicate, split, glue, restore, and removal actions', () => {
        const createActions: readonly [AppAction, string][] = [
            [{ type: 'duplicateClip', payload: { clipId: 'clip-1', targetClipId: 'dup-1' } }, 'dup-1'],
            [{ type: 'duplicateClipToNextBar', payload: { clipId: 'clip-1', targetClipId: 'dup-next' } }, 'dup-next'],
            [
                {
                    type: 'duplicateClipAt',
                    payload: { clipId: 'clip-1', destinationTrackId: 'track-1', startBeat: 8, targetClipId: 'dup-at' },
                },
                'dup-at',
            ],
            [{ type: 'glueClips', payload: { clipIds: ['c1', 'c2'], targetClipId: 'glued-1' } }, 'glued-1'],
            [{ type: 'splitClip', payload: { clipId: 'c1', beat: 2, rightClipId: 'split-right' } }, 'split-right'],
            [
                {
                    type: 'restoreClipSplitState',
                    payload: {
                        clipId: 'split-left',
                        rightClipId: 'split-right-restored',
                        expected: makeSplitSnapshot('split-left', null),
                        replacement: makeSplitSnapshot('split-left', 'split-right-restored'),
                    },
                },
                'split-left',
            ],
            [
                {
                    type: 'restoreClipSplitState',
                    payload: {
                        clipId: 'split-left',
                        rightClipId: 'split-right-restored',
                        expected: makeSplitSnapshot('split-left', null),
                        replacement: makeSplitSnapshot('split-left', 'split-right-restored'),
                    },
                },
                'split-right-restored',
            ],
            [
                {
                    type: 'restoreDrawnClip',
                    payload: {
                        clipId: 'drawn-restored',
                        trackId: 'track-1',
                        startBeat: 0,
                        endBeat: 4,
                        name: 'Drawn',
                        type: 'midi',
                        ripplePlan: null,
                    },
                },
                'drawn-restored',
            ],
            [
                {
                    type: 'restoreClip',
                    payload: {
                        clipId: 'clip-restored',
                        trackId: 'track-1',
                        clipSnapshot: { id: 'clip-restored', trackId: 'track-1', startBeat: 0, endBeat: 4 },
                        ripplePlan: null,
                        midiNotesSnapshot: null,
                        midiCcSnapshot: null,
                        midiPitchBendSnapshot: null,
                    },
                },
                'clip-restored',
            ],
            [
                {
                    type: 'restoreClipGlueState',
                    payload: {
                        expected: makeGlueSnapshot([makeClipSnapshot('glued-1')]),
                        replacement: makeGlueSnapshot([
                            makeClipSnapshot('glue-restored-1'),
                            makeClipSnapshot('glue-restored-2'),
                        ]),
                    },
                },
                'glue-restored-2',
            ],
        ];

        for (const [action, collidingId] of createActions) {
            expect(hasMidiFxIdCollision(collidingId, collisionContext([action]))).toBe(true);
            expect(hasMidiFxIdCollision('unused-id', collisionContext([action]))).toBe(false);
        }

        expect(
            hasMidiFxIdCollision(
                'dup-1',
                collisionContext([
                    { type: 'duplicateClip', payload: { clipId: 'clip-1', targetClipId: 'dup-1' } },
                    { type: 'discardDuplicatedClip', payload: { clipId: 'dup-1' } },
                ])
            )
        ).toBe(false);

        expect(
            hasMidiFxIdCollision(
                'drawn-1',
                collisionContext([
                    {
                        type: 'drawClip',
                        payload: {
                            id: 'drawn-1',
                            trackId: 'track-1',
                            startBeat: 0,
                            endBeat: 4,
                            name: 'Drawn 1',
                            type: 'midi',
                            ripple: false,
                        },
                    },
                    { type: 'discardDrawnClip', payload: { clipId: 'drawn-1', trackId: 'track-1', ripplePlan: null } },
                ])
            )
        ).toBe(false);

        expect(
            hasMidiFxIdCollision(
                'clip-added',
                collisionContext([
                    {
                        type: 'addClip',
                        payload: { id: 'clip-added', trackId: 'track-1', startBeat: 0, endBeat: 4, name: 'C' },
                    },
                    { type: 'removeClip', payload: { clipId: 'clip-added' } },
                ])
            )
        ).toBe(false);
    });

    it('detects collisions across alternative and track-clip-state restore batch actions', () => {
        const altRestoreAction: AppAction = {
            type: 'restoreTrackAlternativeState',
            payload: {
                trackId: 'track-1',
                expected: { alternatives: [{ id: 'alt-1' }], activeAlternativeId: 'alt-1', clips: [] },
                replacement: {
                    alternatives: [{ id: 'alt-restored' }],
                    activeAlternativeId: 'alt-restored',
                    clips: [{ id: 'alt-clip-restored', trackId: 'track-1', startBeat: 0, endBeat: 4 }],
                },
            },
        };
        expect(hasMidiFxIdCollision('alt-restored', collisionContext([altRestoreAction]))).toBe(true);
        expect(hasMidiFxIdCollision('alt-clip-restored', collisionContext([altRestoreAction]))).toBe(true);
        expect(hasMidiFxIdCollision('unused-id', collisionContext([altRestoreAction]))).toBe(false);

        const trackClipStatesAction: AppAction = {
            type: 'restoreTrackClipStates',
            payload: {
                expected: [],
                replacement: [
                    {
                        trackId: 'state-track',
                        clips: [makeClipSnapshot('state-clip', 'state-track')],
                        trackFields: {
                            kind: 'midi',
                            devices: [
                                {
                                    id: 'state-dev',
                                    name: 'Synth',
                                    type: 'builtin-synth',
                                    bypassed: false,
                                    parameterValues: {},
                                },
                            ],
                            frozen: false,
                            freezeState: { status: 'unfrozen' },
                            activeAlternativeId: 'state-alt',
                            alternatives: [
                                {
                                    id: 'state-alt',
                                    name: 'Alt',
                                    clips: [makeClipSnapshot('state-alt-clip', 'state-track')],
                                },
                            ],
                        },
                        midiNotesByClipId: {},
                        midiCcByClipId: {},
                        midiPitchBendByClipId: {},
                        clipSatellites: [],
                        clipAutomationLanes: [],
                    },
                ],
            },
        };
        for (const id of ['state-track', 'state-clip', 'state-dev', 'state-alt', 'state-alt-clip'] as const) {
            expect(hasMidiFxIdCollision(id, collisionContext([trackClipStatesAction]))).toBe(true);
        }
        expect(hasMidiFxIdCollision('unused-id', collisionContext([trackClipStatesAction]))).toBe(false);
    });

    it('detects collisions across track creation, stem import, restoreTrack, and removal actions', () => {
        const trackCreateCases: readonly [AppAction, readonly string[]][] = [
            [
                { type: 'createBus', payload: { name: 'Bus', busId: 'bus-1', initialAlternativeId: 'bus-alt-1' } },
                ['bus-1', 'bus-alt-1'],
            ],
            [
                {
                    type: 'createFolder',
                    payload: { name: 'Folder', folderTrackId: 'folder-1', initialAlternativeId: 'folder-alt-1' },
                },
                ['folder-1', 'folder-alt-1'],
            ],
            [{ type: 'duplicateTrack', payload: { trackId: 'track-1', targetTrackId: 'track-dup' } }, ['track-dup']],
            [
                {
                    type: 'importStemSet',
                    payload: {
                        selectionId: 'sel-1',
                        groupName: 'Stems',
                        projectTempo: 120,
                        folderId: 'stem-folder',
                        folderAlternativeId: 'stem-folder-alt',
                        stems: [
                            {
                                stemId: 's1',
                                sourceName: 'Drums',
                                role: 'kick',
                                sourceTempo: 120,
                                durationSeconds: 4,
                                sourceBytes: 100,
                                decodedBytes: 200,
                                audioBufferId: 'buf-1',
                                trackId: 'stem-track-1',
                                trackName: 'Drums',
                                trackGain: 0.8,
                                trackPan: 0,
                                trackAlternativeId: 'stem-alt-1',
                                clipId: 'stem-clip-1',
                            },
                        ],
                    },
                },
                ['stem-folder', 'stem-folder-alt', 'stem-track-1', 'stem-alt-1', 'stem-clip-1'],
            ],
        ];

        for (const [action, ids] of trackCreateCases) {
            for (const id of ids) {
                expect(hasMidiFxIdCollision(id, collisionContext([action]))).toBe(true);
            }
            expect(hasMidiFxIdCollision('unused-id', collisionContext([action]))).toBe(false);
        }

        // restoreTrack with a full snapshot collides via getPlannedTrackState + extractCreatedTrackId
        const fullRestoredTrack: Track = {
            ...baseTrack,
            id: 'restored-full',
            midiFx: [{ id: 'fx-inside-full-restore', name: 'Arp', type: 'arp', bypassed: false, parameterValues: {} }],
        };
        const restoreFullAction: AppAction = {
            type: 'restoreTrack',
            payload: makeRestoreTrackPayload('restored-full', fullRestoredTrack),
        };
        expect(hasMidiFxIdCollision('restored-full', collisionContext([restoreFullAction]))).toBe(true);
        expect(hasMidiFxIdCollision('fx-inside-full-restore', collisionContext([restoreFullAction]))).toBe(true);

        // restoreTrack with a partial snapshot (decodeTrackSnapshot -> null) falls back to restoredTrackSnapshots
        const partialSnapshot: Partial<Track> & { id: string } = {
            id: 'restored-partial',
            midiFx: [
                { id: 'fx-inside-partial-restore', name: 'Arp', type: 'arp', bypassed: false, parameterValues: {} },
            ],
        };
        const restorePartialAction: AppAction = {
            type: 'restoreTrack',
            payload: makeRestoreTrackPayload('restored-partial', partialSnapshot),
        };
        expect(hasMidiFxIdCollision('fx-inside-partial-restore', collisionContext([restorePartialAction]))).toBe(true);

        // removeTrack, discardCreatedTrack, discardCreatedTracks, and removeAllTracks clear introduced/restored IDs
        expect(
            hasMidiFxIdCollision(
                'fx-inside-partial-restore',
                collisionContext([
                    restorePartialAction,
                    { type: 'removeTrack', payload: { trackId: 'restored-partial' } },
                ])
            )
        ).toBe(false);

        expect(
            hasMidiFxIdCollision(
                'fx-inside-partial-restore',
                collisionContext([
                    {
                        type: 'restoreTracks',
                        payload: { restores: [makeRestoreTrackPayload('restored-partial', partialSnapshot)] },
                    },
                    { type: 'discardCreatedTrack', payload: { trackId: 'restored-partial' } },
                ])
            )
        ).toBe(false);

        expect(
            hasMidiFxIdCollision(
                'fx-inside-partial-restore',
                collisionContext([
                    {
                        type: 'restoreTracks',
                        payload: { restores: [makeRestoreTrackPayload('restored-partial', partialSnapshot)] },
                    },
                    { type: 'discardCreatedTracks', payload: { trackIds: ['restored-partial'] } },
                ])
            )
        ).toBe(false);

        expect(
            hasMidiFxIdCollision(
                'fx-inside-partial-restore',
                collisionContext([restorePartialAction, { type: 'removeAllTracks' }])
            )
        ).toBe(false);
    });

    it('findTargetMidiFx returns undefined for null or non-MIDI tracks and finds matching fx on MIDI tracks', () => {
        expect(findTargetMidiFx(null, 'fx-1')).toBeUndefined();

        const audioTrack: Track = {
            ...baseTrack,
            id: 'audio-1',
            kind: 'audio',
            midiFx: [{ id: 'fx-1', name: 'Arp', type: 'arp', bypassed: false, parameterValues: {} }],
        };
        expect(findTargetMidiFx(audioTrack, 'fx-1')).toBeUndefined();

        const midiTrack: Track = {
            ...baseTrack,
            midiFx: [{ id: 'fx-1', name: 'Arp', type: 'arp', bypassed: false, parameterValues: {} }],
        };
        expect(findTargetMidiFx(midiTrack, 'fx-1')?.id).toBe('fx-1');
        expect(findTargetMidiFx(midiTrack, 'missing')).toBeUndefined();
    });

    it('isSameMidiFxSnapshot compares identity, metadata, key counts, and values', () => {
        const base = {
            id: 'fx-1',
            name: 'Arp',
            type: 'arp' as const,
            bypassed: false,
            parameterValues: { rate: 0.25, mode: 0 },
        };

        expect(isSameMidiFxSnapshot(base, { ...base, parameterValues: { rate: 0.25, mode: 0 } })).toBe(true);
        expect(isSameMidiFxSnapshot(base, { ...base, id: 'fx-2' })).toBe(false);
        expect(isSameMidiFxSnapshot(base, { ...base, name: 'Other' })).toBe(false);
        expect(isSameMidiFxSnapshot(base, { ...base, type: 'velocity' })).toBe(false);
        expect(isSameMidiFxSnapshot(base, { ...base, bypassed: true })).toBe(false);
        expect(isSameMidiFxSnapshot(base, { ...base, parameterValues: { rate: 0.25 } })).toBe(false);
        expect(isSameMidiFxSnapshot(base, { ...base, parameterValues: { rate: 0.5, mode: 0 } })).toBe(false);
        expect(isSameMidiFxSnapshot(base, { ...base, parameterValues: { rate: 0.25, other: 0 } })).toBe(false);
    });

    it('isValidMidiFxSnapshot rejects non-records and malformed fields while accepting valid snapshots', () => {
        const valid = {
            id: 'fx-1',
            name: 'Probability',
            type: 'probability' as const,
            bypassed: false,
            parameterValues: { chance: 80 },
        };

        expect(isValidMidiFxSnapshot(valid)).toBe(true);
        expect(isValidMidiFxSnapshot(null)).toBe(false);
        expect(isValidMidiFxSnapshot(undefined)).toBe(false);
        expect(isValidMidiFxSnapshot('fx-1')).toBe(false);
        expect(isValidMidiFxSnapshot(42)).toBe(false);
        expect(isValidMidiFxSnapshot([valid])).toBe(false);
        expect(isValidMidiFxSnapshot({ ...valid, id: '' })).toBe(false);
        expect(isValidMidiFxSnapshot({ ...valid, id: 123 })).toBe(false);
        expect(isValidMidiFxSnapshot({ ...valid, name: 123 })).toBe(false);
        expect(isValidMidiFxSnapshot({ ...valid, type: 'compressor' })).toBe(false);
        expect(isValidMidiFxSnapshot({ ...valid, bypassed: 'false' })).toBe(false);
        expect(isValidMidiFxSnapshot({ ...valid, parameterValues: null })).toBe(false);
        expect(isValidMidiFxSnapshot({ ...valid, parameterValues: [1] })).toBe(false);
        expect(isValidMidiFxSnapshot({ ...valid, parameterValues: { chance: Number.NaN } })).toBe(false);
        expect(isValidMidiFxSnapshot({ ...valid, parameterValues: { chance: Number.POSITIVE_INFINITY } })).toBe(false);
        expect(isValidMidiFxSnapshot({ ...valid, parameterValues: { chance: '80' } })).toBe(false);
    });
});
