import { expect } from 'vitest';

import { trackStore, type Track } from '#/modules/Arrangement/stores';
import { type AppAction } from '#/utils/handlerContract';

import { undoStore } from '../../stores/undoStore';

import { type Slice1DivergedFixture } from './drumPreviewBranchConflictFixtures';

function requireLiveTrackAndClip(): { track: Track; clip: Track['clips'][number] } {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === 'track-live');
    const clip = track?.clips.find((candidate) => candidate.id === 'clip-live');
    if (!track || !clip) {
        throw new Error('Expected seeded track-live and clip-live');
    }
    return { track, clip };
}

function createTrackSnapshotFixture(
    title: string,
    actionType: Slice1DivergedFixture['actionType'],
    buildAction: (live: { track: Track; clip: Track['clips'][number] }) => AppAction
): Slice1DivergedFixture {
    let before: typeof trackStore.value = null;
    return {
        title,
        actionType,
        createDivergedAction: () => {
            before = structuredClone(trackStore.value);
            return buildAction(requireLiveTrackAndClip());
        },
        verifyRefusalNonEffects: () => {
            expect(trackStore.value).toEqual(before);
        },
        cleanup: () => {
            before = null;
        },
    };
}

function createRemoveClipRedoFixture(): Slice1DivergedFixture {
    let beforeTracks: typeof trackStore.value = null;
    let savedUndo: typeof undoStore.value = null;
    return {
        title: 'removeClip refuses a paired redo whose clipSnapshot diverged from live state',
        actionType: 'removeClip',
        createDivergedAction: () => {
            beforeTracks = structuredClone(trackStore.value);
            savedUndo = structuredClone(undoStore.value);
            const { track, clip } = requireLiveTrackAndClip();
            const divergedClip = { ...structuredClone(clip), name: 'Before peer edit' };
            const redoAction: Extract<AppAction, { type: 'removeClip' }> = {
                type: 'removeClip',
                payload: { clipId: clip.id, ripple: false },
            };
            const inverseAction: Extract<AppAction, { type: 'restoreClip' }> = {
                type: 'restoreClip',
                payload: {
                    clipId: clip.id,
                    trackId: track.id,
                    clipSnapshot: divergedClip,
                    clipIndex: 0,
                    clipOrder: track.clips.map((candidate) => candidate.id),
                    ripplePlan: null,
                    midiNotesSnapshot: null,
                    midiCcSnapshot: null,
                    midiPitchBendSnapshot: null,
                    retiredTakeLanes: [],
                },
            };
            undoStore.set({
                past: [],
                future: [
                    {
                        kind: 'action',
                        id: 'undo-remove-clip-conflict-fixture',
                        label: 'Remove clip',
                        timestamp: 1,
                        source: 'manual',
                        action: redoAction,
                        inverseAction,
                        redoAction,
                    },
                ],
            });
            return redoAction;
        },
        verifyRefusalNonEffects: () => {
            expect(trackStore.value).toEqual(beforeTracks);
        },
        cleanup: () => {
            undoStore.set(savedUndo ?? { past: [], future: [] });
            savedUndo = null;
            beforeTracks = null;
        },
    };
}

function trackFieldsOf(track: Track) {
    return {
        kind: track.kind,
        devices: structuredClone(track.devices),
        frozen: track.frozen,
        frozenBufferId: track.frozenBufferId,
        freezeState: structuredClone(track.freezeState),
        activeAlternativeId: track.activeAlternativeId,
        alternatives: structuredClone(track.alternatives),
    };
}

export const CLIP_LIFECYCLE_CONFLICT_FIXTURES: readonly Slice1DivergedFixture[] = [
    createTrackSnapshotFixture(
        'restoreClip refuses when clipId already exists on the live track',
        'restoreClip',
        ({ track, clip }) => ({
            type: 'restoreClip',
            payload: {
                clipId: clip.id,
                trackId: track.id,
                clipSnapshot: structuredClone(clip),
                clipIndex: 0,
                clipOrder: track.clips.map((candidate) => candidate.id),
                ripplePlan: null,
                midiNotesSnapshot: null,
                midiCcSnapshot: null,
                midiPitchBendSnapshot: null,
                retiredTakeLanes: [],
            },
        })
    ),
    createRemoveClipRedoFixture(),
    createTrackSnapshotFixture(
        'restoreTrackClipStates refuses when expected track clips diverge from live state',
        'restoreTrackClipStates',
        ({ track }) => {
            const fields = trackFieldsOf(track);
            return {
                type: 'restoreTrackClipStates',
                payload: {
                    expected: [
                        {
                            trackId: track.id,
                            clips: [],
                            trackFields: structuredClone(fields),
                            midiNotesByClipId: {},
                            midiCcByClipId: {},
                            midiPitchBendByClipId: {},
                            clipSatellites: [],
                            clipAutomationLanes: [],
                        },
                    ],
                    replacement: [
                        {
                            trackId: track.id,
                            clips: [],
                            trackFields: structuredClone(fields),
                            midiNotesByClipId: {},
                            midiCcByClipId: {},
                            midiPitchBendByClipId: {},
                            clipSatellites: [],
                            clipAutomationLanes: [],
                        },
                    ],
                },
            };
        }
    ),
    createTrackSnapshotFixture(
        'discardDuplicatedClip refuses when generatedMidiStateGuard diverges from live clip',
        'discardDuplicatedClip',
        ({ clip }) => ({
            type: 'discardDuplicatedClip',
            payload: {
                clipId: clip.id,
                generatedMidiStateGuard: {
                    entityJson: JSON.stringify({ ...clip, name: 'Before peer edit' }),
                    midiByClipIdJson: JSON.stringify({}),
                },
            },
        })
    ),
    createTrackSnapshotFixture('addClip refuses when pinned clip id already exists', 'addClip', () => ({
        type: 'addClip',
        payload: {
            id: 'clip-live',
            trackId: 'track-live',
            name: 'Duplicate id',
            startBeat: 8,
            endBeat: 12,
            type: 'audio',
        },
    })),
    createTrackSnapshotFixture(
        'restoreDrawnClip refuses when clipId already exists on the live track',
        'restoreDrawnClip',
        () => ({
            type: 'restoreDrawnClip',
            payload: {
                clipId: 'clip-live',
                trackId: 'track-live',
                startBeat: 8,
                endBeat: 12,
                name: 'Drawn clip',
                type: 'audio',
                ripplePlan: null,
                retiredTakeLanes: [],
            },
        })
    ),
    createTrackSnapshotFixture('duplicateClip refuses when targetClipId already exists', 'duplicateClip', () => ({
        type: 'duplicateClip',
        payload: { clipId: 'clip-live', targetClipId: 'clip-midi' },
    })),
    createTrackSnapshotFixture('duplicateClipAt refuses when targetClipId already exists', 'duplicateClipAt', () => ({
        type: 'duplicateClipAt',
        payload: {
            clipId: 'clip-live',
            destinationTrackId: 'track-live',
            startBeat: 8,
            targetClipId: 'clip-midi',
        },
    })),
    createTrackSnapshotFixture(
        'duplicateClipToNextBar refuses when targetClipId already exists',
        'duplicateClipToNextBar',
        () => ({
            type: 'duplicateClipToNextBar',
            payload: { clipId: 'clip-live', targetClipId: 'clip-midi' },
        })
    ),
    createTrackSnapshotFixture(
        'setClipLoopLength refuses when the target clip is missing',
        'setClipLoopLength',
        () => ({
            type: 'setClipLoopLength',
            payload: { clipId: 'clip-missing', loopLength: 4 },
        })
    ),
];
