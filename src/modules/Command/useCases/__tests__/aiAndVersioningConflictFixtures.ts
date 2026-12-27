import { expect } from 'vitest';

import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    defaultTrackState,
    markerStore,
    sanitizeTrackSnapshot,
    trackStore,
    type Track,
} from '#/modules/Arrangement/stores';
import { addClip, createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { type AppAction } from '#/utils/handlerContract';
import {
    type ConfirmPayload,
    NotificationEventBus,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { getCommandHandler } from '../getCommandHandler';

import { type Slice1DivergedFixture } from './drumPreviewBranchConflictFixtures';

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

type SavedArrangementState = {
    tracks: typeof trackStore.value;
    midi: typeof midiStore.value;
    markers: typeof markerStore.value;
};

function saveArrangementState(): SavedArrangementState {
    return {
        tracks: trackStore.value ? structuredClone(trackStore.value) : null,
        midi: midiStore.value ? structuredClone(midiStore.value) : null,
        markers: markerStore.value ? structuredClone(markerStore.value) : null,
    };
}

function restoreArrangementState(saved: SavedArrangementState | null): void {
    if (!saved) {
        return;
    }
    setTrackStoreState(saved.tracks ?? structuredClone(defaultTrackState));
    if (saved.midi) {
        midiStore.set(saved.midi);
    }
    if (saved.markers) {
        markerStore.set(saved.markers);
    }
}

function seedDrumTrack(clips: Track['clips'] = []): void {
    flushAutomergeStorageWrites();
    configureAutomergeStoragePort(null);
    const track = { ...createTrack({ id: 'ai-drums', name: 'Drums', kind: 'midi' }), clips };
    setTrackStoreState({
        ...defaultTrackState,
        tracks: [track],
        selectedTrackId: 'ai-drums',
    });
    midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
}

function createReplayReplaceNotesFixture(): Slice1DivergedFixture {
    let saved: SavedArrangementState | null = null;
    let snapshotBeforeRefusal: SavedArrangementState | null = null;
    const sourceNotes = [{ id: 'n-src', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }];
    const peerNotes = [{ id: 'n-peer', pitch: 67, startBeat: 0, duration: 1, velocity: 110 }];
    const replacementNotes = [{ id: 'n-rep', pitch: 64, startBeat: 0, duration: 1, velocity: 95 }];

    return {
        title: 'replayGeneratedMidi (replace-notes) refuses when expectedNotes diverge',
        actionType: 'replayGeneratedMidi',
        createDivergedAction: () => {
            saved = saveArrangementState();
            seedDrumTrack();
            const clip = addClip({
                id: 'replay-clip',
                trackId: 'ai-drums',
                startBeat: 0,
                endBeat: 4,
                name: 'Source',
                type: 'midi',
            });
            if (!clip) {
                throw new Error('Expected replay source clip');
            }
            midiStore.set({
                probabilitySeed: 1,
                notesByClipId: { 'replay-clip': peerNotes },
                ccByClipId: {},
                pitchBendByClipId: {},
            });
            snapshotBeforeRefusal = saveArrangementState();
            return {
                type: 'replayGeneratedMidi',
                payload: {
                    operation: {
                        kind: 'replace-notes',
                        trackId: 'ai-drums',
                        clip: {
                            id: clip.id,
                            trackId: clip.trackId,
                            name: clip.name,
                            startBeat: clip.startBeat,
                            endBeat: clip.endBeat,
                            type: 'midi',
                        },
                        expectedNotes: sourceNotes,
                        replacementNotes,
                    },
                },
            };
        },
        verifyRefusalNonEffects: () => {
            expect(trackStore.value).toEqual(snapshotBeforeRefusal?.tracks);
            expect(midiStore.value).toEqual(snapshotBeforeRefusal?.midi);
        },
        cleanup: () => {
            restoreArrangementState(saved);
            saved = null;
            snapshotBeforeRefusal = null;
        },
    };
}

function createReplayCreateClipFixture(): Slice1DivergedFixture {
    let saved: SavedArrangementState | null = null;
    let snapshotBeforeRefusal: SavedArrangementState | null = null;
    const expectedSourceNotes = [{ id: 'n-src', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }];
    const peerSourceNotes = [{ id: 'n-peer', pitch: 72, startBeat: 0, duration: 1, velocity: 90 }];

    return {
        title: 'replayGeneratedMidi (create-clip) refuses when source notes diverge',
        actionType: 'replayGeneratedMidi',
        createDivergedAction: () => {
            saved = saveArrangementState();
            seedDrumTrack();
            const clip = addClip({
                id: 'source-clip',
                trackId: 'ai-drums',
                startBeat: 0,
                endBeat: 4,
                name: 'Source',
                type: 'midi',
            });
            if (!clip) {
                throw new Error('Expected replay source clip');
            }
            midiStore.set({
                probabilitySeed: 1,
                notesByClipId: { 'source-clip': peerSourceNotes },
                ccByClipId: {},
                pitchBendByClipId: {},
            });
            snapshotBeforeRefusal = saveArrangementState();
            const sourceClip = {
                id: clip.id,
                trackId: clip.trackId,
                name: clip.name,
                startBeat: clip.startBeat,
                endBeat: clip.endBeat,
                type: 'midi' as const,
            };
            return {
                type: 'replayGeneratedMidi',
                payload: {
                    operation: {
                        kind: 'create-clip',
                        source: { trackId: 'ai-drums', clip: sourceClip, notes: expectedSourceNotes },
                        targetTrackId: 'ai-drums',
                        clip: { ...sourceClip, id: 'generated-clip', name: 'Generated' },
                        notes: [{ id: 'n-gen', pitch: 36, startBeat: 0, duration: 1, velocity: 100 }],
                    },
                },
            };
        },
        verifyRefusalNonEffects: () => {
            expect(trackStore.value).toEqual(snapshotBeforeRefusal?.tracks);
            expect(midiStore.value).toEqual(snapshotBeforeRefusal?.midi);
        },
        cleanup: () => {
            restoreArrangementState(saved);
            saved = null;
            snapshotBeforeRefusal = null;
        },
    };
}

function createReplayCreateTrackFixture(): Slice1DivergedFixture {
    let saved: SavedArrangementState | null = null;
    let snapshotBeforeRefusal: SavedArrangementState | null = null;
    const sourceNotes = [{ id: 'n-src', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }];

    return {
        title: 'replayGeneratedMidi (create-track) refuses on track ID collision',
        actionType: 'replayGeneratedMidi',
        createDivergedAction: () => {
            saved = saveArrangementState();
            seedDrumTrack();
            const source = addClip({
                id: 'source-clip',
                trackId: 'ai-drums',
                startBeat: 0,
                endBeat: 4,
                name: 'Source',
                type: 'midi',
            });
            if (!source) {
                throw new Error('Expected replay source clip');
            }
            const colliding = createTrack({ id: 'generated-track', name: 'Peer Track', kind: 'midi' });
            setTrackStoreState({
                ...trackStore.value!,
                tracks: [...trackStore.value!.tracks, colliding],
            });
            midiStore.set({
                probabilitySeed: 1,
                notesByClipId: { 'source-clip': sourceNotes },
                ccByClipId: {},
                pitchBendByClipId: {},
            });
            snapshotBeforeRefusal = saveArrangementState();
            const sourceClip = {
                id: source.id,
                trackId: source.trackId,
                name: source.name,
                startBeat: source.startBeat,
                endBeat: source.endBeat,
                type: 'midi' as const,
            };
            const generatedClip = {
                id: 'generated-clip',
                trackId: 'generated-track',
                name: 'Generated',
                startBeat: 0,
                endBeat: 4,
                type: 'midi' as const,
            };
            const canonicalGeneratedTrack = sanitizeTrackSnapshot({
                tracks: [
                    {
                        ...createTrack({ id: 'generated-track', name: 'Generated', kind: 'midi' }),
                        clips: [generatedClip],
                    },
                ],
                selectedTrackId: null,
            }).tracks[0];
            if (!canonicalGeneratedTrack) {
                throw new Error('Expected canonical generated track snapshot');
            }
            return {
                type: 'replayGeneratedMidi',
                payload: {
                    operation: {
                        kind: 'create-track',
                        source: { trackId: 'ai-drums', clip: sourceClip, notes: sourceNotes },
                        trackJson: JSON.stringify(canonicalGeneratedTrack),
                        trackIndex: 1,
                        clip: generatedClip,
                        notes: [{ id: 'n-gen', pitch: 36, startBeat: 0, duration: 1, velocity: 100 }],
                    },
                },
            };
        },
        verifyRefusalNonEffects: () => {
            expect(trackStore.value).toEqual(snapshotBeforeRefusal?.tracks);
            expect(midiStore.value).toEqual(snapshotBeforeRefusal?.midi);
        },
        cleanup: () => {
            restoreArrangementState(saved);
            saved = null;
            snapshotBeforeRefusal = null;
        },
    };
}

function createMaterializedGeneratorFixture(
    actionType:
        | 'generateDrumPattern'
        | 'generateMelody'
        | 'generateChordProgression'
        | 'generateFill'
        | 'generateAllTransitions',
    createAction: () => AppAction,
    seedSections?: boolean
): Slice1DivergedFixture {
    let saved: SavedArrangementState | null = null;
    let snapshotBeforeRefusal: SavedArrangementState | null = null;
    let previousBus: Parameters<typeof setNotificationEventBus>[0] | null = null;

    return {
        title: `${actionType} refuses re-execution after its materialized clip diverges`,
        actionType,
        createDivergedAction: async () => {
            saved = saveArrangementState();
            try {
                previousBus = Container.get(NotificationEventBus);
            } catch {
                previousBus = null;
            }
            setNotificationEventBus(createEventBus<NotificationEvents>());
            seedDrumTrack();
            if (seedSections) {
                markerStore.set({
                    markers: [],
                    sections: [
                        { id: 's-1', startBeat: 0, endBeat: 16, name: 'Verse', color: '#111111' },
                        { id: 's-2', startBeat: 16, endBeat: 32, name: 'Chorus', color: '#222222' },
                    ],
                });
            }
            const action = createAction();
            const handler = getCommandHandler(action);
            if (!handler) {
                throw new Error(`Expected registered handler for ${actionType}`);
            }
            handler.describe(action);
            const result = await handler.execute(action);
            expect(result).toEqual({ status: 'written' });

            const track = trackStore.value?.tracks.find((candidate) => candidate.id === 'ai-drums');
            const clip = track?.clips[0];
            if (!track || !clip) {
                throw new Error(`Expected ${actionType} to place a clip`);
            }
            setTrackStoreState({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.map((candidate) => {
                    if (candidate.id !== 'ai-drums') {
                        return candidate;
                    }
                    return { ...candidate, clips: [{ ...clip, name: 'Collaborator Edited Clip' }] };
                }),
            });
            snapshotBeforeRefusal = saveArrangementState();
            return action;
        },
        verifyRefusalNonEffects: () => {
            expect(trackStore.value).toEqual(snapshotBeforeRefusal?.tracks);
            expect(midiStore.value).toEqual(snapshotBeforeRefusal?.midi);
            expect(markerStore.value).toEqual(snapshotBeforeRefusal?.markers);
        },
        cleanup: () => {
            restoreArrangementState(saved);
            if (previousBus) {
                setNotificationEventBus(previousBus);
            } else {
                Container.clear();
            }
            previousBus = null;
            saved = null;
            snapshotBeforeRefusal = null;
        },
    };
}

function createAutoOrganizeConflictFixture(): Slice1DivergedFixture {
    let saved: SavedArrangementState | null = null;
    let snapshotBeforeRefusal: SavedArrangementState | null = null;

    return {
        title: 'autoOrganizeProject refuses a guarded replay when expectedTracks diverge',
        actionType: 'autoOrganizeProject',
        createDivergedAction: () => {
            saved = saveArrangementState();
            seedDrumTrack();
            setTrackStoreState({
                ...defaultTrackState,
                tracks: [{ ...createTrack({ id: 'org-track', name: 'Peer Renamed', kind: 'midi' }), color: '#112233' }],
                selectedTrackId: 'org-track',
            });
            snapshotBeforeRefusal = saveArrangementState();
            return {
                type: 'autoOrganizeProject',
                payload: {
                    tracks: [],
                    expectedTracks: [{ trackId: 'org-track', name: 'Original Name', color: '#112233', parentId: null }],
                    replacementTracks: [{ trackId: 'org-track', name: 'Kick', color: '#aa0000', parentId: null }],
                },
            };
        },
        verifyRefusalNonEffects: () => {
            expect(trackStore.value).toEqual(snapshotBeforeRefusal?.tracks);
        },
        cleanup: () => {
            restoreArrangementState(saved);
            saved = null;
            snapshotBeforeRefusal = null;
        },
    };
}

export const AI_AND_VERSIONING_CONFLICT_FIXTURES: readonly Slice1DivergedFixture[] = [
    createReplayReplaceNotesFixture(),
    createReplayCreateClipFixture(),
    createReplayCreateTrackFixture(),
    createMaterializedGeneratorFixture('generateDrumPattern', () => ({
        type: 'generateDrumPattern',
        payload: { style: 'rock', trackId: 'ai-drums', startBeat: 0, seed: 42 },
    })),
    createMaterializedGeneratorFixture('generateMelody', () => ({
        type: 'generateMelody',
        payload: { style: 'simple', trackId: 'ai-drums', startBeat: 0, seed: 42 },
    })),
    createMaterializedGeneratorFixture('generateChordProgression', () => ({
        type: 'generateChordProgression',
        payload: { style: 'pop', trackId: 'ai-drums', startBeat: 0, seed: 42 },
    })),
    createMaterializedGeneratorFixture('generateFill', () => ({
        type: 'generateFill',
        payload: { atBeat: 8, durationBeats: 2, style: 'descending' },
    })),
    createMaterializedGeneratorFixture(
        'generateAllTransitions',
        () => ({ type: 'generateAllTransitions', payload: undefined }),
        true
    ),
    createAutoOrganizeConflictFixture(),
];
