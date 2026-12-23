import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import {
    defaultTrackState,
    markerStore,
    sanitizeTrackSnapshot,
    trackStore,
    type Track,
} from '#/modules/Arrangement/stores';
import { addClip, createTrack, setArrangementEventBus, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { clearHandlerRegistry, getHandlerMap, macroStore, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    redo,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import { setNotesForClip } from '#/modules/MIDI/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

const llmMocks = vi.hoisted(() => ({
    llmGenerateNotes: vi.fn(),
}));

vi.mock('#/modules/AiGeneration/handlers/aiMidi/llmNoteHelpers', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AiGeneration/handlers/aiMidi/llmNoteHelpers')>()),
    llmGenerateNotes: llmMocks.llmGenerateNotes,
}));

type NotificationEvents = {
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
};

type ArrangementTrackEvents = {
    'track.removed': { trackId: string };
    'track.selectionChanged': { trackId: string | null; previousTrackId: string | null };
};

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function trackById(trackId: string): Track | undefined {
    return trackStore.value?.tracks.find((track) => track.id === trackId);
}

function clipsOnTrack(trackId: string): Track['clips'] {
    return trackById(trackId)?.clips ?? [];
}

function seedTwoSections(): void {
    markerStore.set({
        markers: [],
        sections: [
            { id: 's1', startBeat: 0, endBeat: 16, name: 'Verse', color: '#111111' },
            { id: 's2', startBeat: 16, endBeat: 32, name: 'Chorus', color: '#222222' },
        ],
    });
}

describe('AI generation conflict guards and redo step-over', () => {
    let notifications: NotifyPayload[] = [];
    let unsubscribeFromNotifications: () => void = () => undefined;

    beforeEach(() => {
        Container.clear();
        fillCommandRegisteredPorts();
        fillAudioEngineToken();
        const notificationEventBus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeFromNotifications = notificationEventBus.on('ui.notify', (notification) => {
            notifications.push(notification);
        });
        setNotificationEventBus(notificationEventBus);
        setArrangementEventBus(createEventBus<ArrangementTrackEvents>());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('generation conflict guards integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        automationStore.set({ lanes: [] });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        markerStore.set({ markers: [], sections: [] });
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [createTrack({ id: 't-drums', name: 'Drums', kind: 'midi' })],
            selectedTrackId: 't-drums',
        });
    });

    afterEach(() => {
        llmMocks.llmGenerateNotes.mockReset();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        setTrackStoreState(structuredClone(defaultTrackState));
        markerStore.set({ markers: [], sections: [] });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        unsubscribeFromNotifications();
        unsubscribeFromNotifications = () => undefined;
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it.each([
        ['generateDrumPattern', 'rock'],
        ['generateMelody', 'simple'],
        ['generateChordProgression', 'pop'],
    ] as const)(
        'marks %s as canReportConflict and preserves clip ID and notes across undo/redo/undo',
        async (type, style) => {
            const handler = getHandlerMap()[type];
            expect(handler?.canReportConflict).toBe(true);

            await executeAppAction({ type, payload: { style, trackId: 't-drums', startBeat: 8 } });
            const originalClip = clipsOnTrack('t-drums')[0];
            if (!originalClip) {
                throw new Error(`Expected ${type} to create a clip`);
            }
            const originalNotes = structuredClone(midiStore.value?.notesByClipId[originalClip.id] ?? []);

            expect((await undo()).headConsumed).toBe(true);
            expect(clipsOnTrack('t-drums')).toHaveLength(0);

            await redo();
            const redoneClip = clipsOnTrack('t-drums')[0];
            expect(redoneClip).toEqual(originalClip);
            expect(midiStore.value?.notesByClipId[originalClip.id]).toEqual(originalNotes);
            expect(undoHistoryStore.value?.future).toHaveLength(0);

            expect((await undo()).headConsumed).toBe(true);
            expect(clipsOnTrack('t-drums')).toHaveLength(0);
        }
    );

    it.each([
        ['generateDrumPattern', 'rock'],
        ['generateMelody', 'simple'],
        ['generateChordProgression', 'pop'],
    ] as const)(
        'restores the created track and clip with exact IDs across undo/redo/undo for %s',
        async (type, style) => {
            setTrackStoreState({ ...defaultTrackState, tracks: [], selectedTrackId: null });

            await executeAppAction({ type, payload: { style, startBeat: 4 } });
            const createdTrack = trackStore.value?.tracks[0];
            const createdClip = createdTrack?.clips[0];
            if (!createdTrack || !createdClip) {
                throw new Error(`Expected ${type} to create a track and clip`);
            }
            const originalNotes = structuredClone(midiStore.value?.notesByClipId[createdClip.id] ?? []);

            expect((await undo()).headConsumed).toBe(true);
            expect(trackStore.value?.tracks).toHaveLength(0);

            await redo();
            expect(trackStore.value?.tracks.map((track) => track.id)).toEqual([createdTrack.id]);
            expect(trackById(createdTrack.id)?.clips).toEqual([createdClip]);
            expect(midiStore.value?.notesByClipId[createdClip.id]).toEqual(originalNotes);
            expect(undoHistoryStore.value?.future).toHaveLength(0);

            expect((await undo()).headConsumed).toBe(true);
            expect(trackStore.value?.tracks).toHaveLength(0);
        }
    );

    it.each([
        ['generateDrumPattern', 'rock'],
        ['generateMelody', 'simple'],
        ['generateChordProgression', 'pop'],
    ] as const)('conflicts on redo when the target track for %s was deleted', async (type, style) => {
        await executeAppAction({ type, payload: { style, trackId: 't-drums', startBeat: 8 } });
        expect((await undo()).headConsumed).toBe(true);
        setTrackStoreState({ ...defaultTrackState, tracks: [], selectedTrackId: null });

        await redo({ stepOverConflicts: false });
        expect(undoHistoryStore.value?.future).toHaveLength(1);
        expect(notifications.some((note) => note.message.includes('Cannot redo'))).toBe(true);
        expect(trackStore.value?.tracks).toHaveLength(0);
    });

    it.each([
        ['generateDrumPattern', 'rock'],
        ['generateMelody', 'simple'],
        ['generateChordProgression', 'pop'],
    ] as const)('conflicts on redo when the clip ID for %s survived with edited notes', async (type, style) => {
        await executeAppAction({ type, payload: { style, trackId: 't-drums', startBeat: 8 } });
        const clip = clipsOnTrack('t-drums')[0];
        if (!clip) {
            throw new Error(`Expected ${type} to create a clip`);
        }
        expect((await undo()).headConsumed).toBe(true);

        setTrackStoreState({
            ...defaultTrackState,
            tracks: [
                {
                    ...trackById('t-drums')!,
                    clips: [{ ...clip, name: 'Collaborator Edit' }],
                },
            ],
            selectedTrackId: 't-drums',
        });
        const peerNotes = [{ id: 'peer-note', pitch: 67, startBeat: 0, duration: 1, velocity: 110 }];
        setNotesForClip(clip.id, peerNotes);

        await redo({ stepOverConflicts: false });
        expect(undoHistoryStore.value?.future).toHaveLength(1);
        expect(notifications.some((note) => note.message.includes('Cannot redo'))).toBe(true);
        expect(clipsOnTrack('t-drums')[0]?.name).toBe('Collaborator Edit');
        expect(midiStore.value?.notesByClipId[clip.id]).toEqual(peerNotes);
    });

    it('steps redo over a conflicted generateDrumPattern entry onto a valid rename edit', async () => {
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [
                createTrack({ id: 't-drums', name: 'Drums', kind: 'midi' }),
                createTrack({ id: 't-other', name: 'Keys', kind: 'midi' }),
            ],
            selectedTrackId: 't-drums',
        });
        await executeAppAction({
            type: 'generateDrumPattern',
            payload: { style: 'rock', trackId: 't-drums', startBeat: 8 },
        });
        await executeAppAction({ type: 'renameTrack', payload: { trackId: 't-other', name: 'Keys Renamed' } });
        const clip = clipsOnTrack('t-drums')[0];
        if (!clip) {
            throw new Error('Expected generated drum clip');
        }

        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(undoHistoryStore.value?.future).toHaveLength(2);

        // Diverge the generated clip id so generateDrumPattern redo conflicts.
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [
                {
                    ...trackById('t-drums')!,
                    clips: [{ ...clip, name: 'Peer Clip' }],
                },
                trackById('t-other')!,
            ],
            selectedTrackId: 't-drums',
        });

        await redo();
        expect(trackById('t-other')?.name).toBe('Keys Renamed');
        expect(clipsOnTrack('t-drums')[0]?.name).toBe('Peer Clip');
        expect(
            undoHistoryStore.value?.future.map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind))
        ).toEqual(['generateDrumPattern']);
    });

    it('marks generateFill as canReportConflict and conflicts on redo when target track is deleted or clip collided', async () => {
        const handler = getHandlerMap().generateFill;
        expect(handler?.canReportConflict).toBe(true);

        await executeAppAction({ type: 'generateFill', payload: { atBeat: 14, durationBeats: 2 } });
        const clip = clipsOnTrack('t-drums')[0];
        if (!clip) {
            throw new Error('Expected placed fill clip');
        }
        expect((await undo()).headConsumed).toBe(true);

        // Deleted drum track must refuse with conflict (not no-write).
        setTrackStoreState({ ...defaultTrackState, tracks: [], selectedTrackId: null });
        await redo({ stepOverConflicts: false });
        expect(undoHistoryStore.value?.future).toHaveLength(1);
        expect(notifications.some((note) => note.message.includes('Cannot redo'))).toBe(true);

        // Restore drum track with colliding edited clip.
        notifications = [];
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [
                {
                    ...createTrack({ id: 't-drums', name: 'Drums', kind: 'midi' }),
                    clips: [{ ...clip, name: 'Edited Fill' }],
                },
            ],
            selectedTrackId: 't-drums',
        });
        const beforeCollisionNotes = structuredClone(midiStore.value?.notesByClipId[clip.id]);
        await redo({ stepOverConflicts: false });
        expect(undoHistoryStore.value?.future).toHaveLength(1);
        expect(notifications.some((note) => note.message.includes('Cannot redo'))).toBe(true);
        expect(clipsOnTrack('t-drums')[0]?.name).toBe('Edited Fill');
        expect(midiStore.value?.notesByClipId[clip.id]).toEqual(beforeCollisionNotes);
    });

    it('conflicts on created-track generateFill redo without leaving an orphan track on clip collision or new Drums track', async () => {
        setTrackStoreState({ ...defaultTrackState, tracks: [], selectedTrackId: null });
        await executeAppAction({ type: 'generateFill', payload: { atBeat: 0, durationBeats: 2 } });
        const createdTrack = trackStore.value?.tracks[0];
        const createdClip = createdTrack?.clips[0];
        if (!createdTrack || !createdClip) {
            throw new Error('Expected generateFill to create a Drums track and clip');
        }
        expect((await undo()).headConsumed).toBe(true);
        expect(trackStore.value?.tracks).toHaveLength(0);

        // Collision in ghostClips must refuse atomically with zero created track.
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [],
            ghostClips: [{ ...createdClip, name: 'Ghost Collision' }],
            selectedTrackId: null,
        });
        await redo({ stepOverConflicts: false });
        expect(trackStore.value?.tracks).toHaveLength(0);
        expect(undoHistoryStore.value?.future).toHaveLength(1);

        // Collision in an inactive alternative clip must refuse atomically with zero created track.
        const peerTrack = {
            ...createTrack({ id: 't-peer', name: 'Keys', kind: 'midi' }),
            alternatives: [{ id: 'alt-peer', name: 'Alt', clips: [{ ...createdClip, trackId: 't-peer' }] }],
        };
        setTrackStoreState({ ...defaultTrackState, tracks: [peerTrack], ghostClips: [], selectedTrackId: 't-peer' });
        await redo({ stepOverConflicts: false });
        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual(['t-peer']);
        expect(undoHistoryStore.value?.future).toHaveLength(1);

        // Collaborator creates a Drums MIDI track after undo: redo must conflict rather than duplicate Drums.
        const peerDrums = createTrack({ id: 't-peer-drums', name: 'Drums', kind: 'midi' });
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [peerDrums],
            ghostClips: [],
            selectedTrackId: 't-peer-drums',
        });
        await redo({ stepOverConflicts: false });
        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual(['t-peer-drums']);
        expect(undoHistoryStore.value?.future).toHaveLength(1);
    });

    it('marks generateAllTransitions as canReportConflict and conflicts on redo when sections are deleted or moved', async () => {
        const handler = getHandlerMap().generateAllTransitions;
        expect(handler?.canReportConflict).toBe(true);

        seedTwoSections();
        await executeAppAction({ type: 'generateAllTransitions', payload: undefined });
        expect(clipsOnTrack('t-drums')).toHaveLength(1);
        expect((await undo()).headConsumed).toBe(true);

        // Collaborator deletes all sections before redo.
        markerStore.set({ markers: [], sections: [] });
        await redo({ stepOverConflicts: false });
        expect(undoHistoryStore.value?.future).toHaveLength(1);
        expect(clipsOnTrack('t-drums')).toHaveLength(0);
        expect(notifications.some((note) => note.message.includes('Cannot redo'))).toBe(true);

        // Collaborator moves the section boundary before redo.
        notifications = [];
        markerStore.set({
            markers: [],
            sections: [
                { id: 's1', startBeat: 0, endBeat: 24, name: 'Verse', color: '#111111' },
                { id: 's2', startBeat: 24, endBeat: 40, name: 'Chorus', color: '#222222' },
            ],
        });
        await redo({ stepOverConflicts: false });
        expect(undoHistoryStore.value?.future).toHaveLength(1);
        expect(clipsOnTrack('t-drums')).toHaveLength(0);
        expect(notifications.some((note) => note.message.includes('Cannot redo'))).toBe(true);
    });

    it('steps redo over a conflicted generateAllTransitions entry onto a valid rename edit', async () => {
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [
                createTrack({ id: 't-drums', name: 'Drums', kind: 'midi' }),
                createTrack({ id: 't-other', name: 'Keys', kind: 'midi' }),
            ],
            selectedTrackId: 't-drums',
        });
        seedTwoSections();
        await executeAppAction({ type: 'generateAllTransitions', payload: undefined });
        await executeAppAction({ type: 'renameTrack', payload: { trackId: 't-other', name: 'Keys Renamed' } });

        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);

        // Delete sections so generateAllTransitions redo conflicts.
        markerStore.set({ markers: [], sections: [] });

        await redo();
        expect(trackById('t-other')?.name).toBe('Keys Renamed');
        expect(clipsOnTrack('t-drums')).toHaveLength(0);
        expect(
            undoHistoryStore.value?.future.map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind))
        ).toEqual(['generateAllTransitions']);
    });

    it('steps redo over a conflicted replayGeneratedMidi entry onto a valid rename edit', async () => {
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [
                createTrack({ id: 't-drums', name: 'Drums', kind: 'midi' }),
                createTrack({ id: 't-other', name: 'Keys', kind: 'midi' }),
            ],
            selectedTrackId: 't-drums',
        });
        await executeAppAction({
            type: 'addClip',
            payload: { id: 'src', trackId: 't-drums', startBeat: 0, endBeat: 4, name: 'Source', type: 'midi' },
        });
        await executeAppAction({
            type: 'addNotes',
            payload: { clipId: 'src', notes: [{ pitch: 60, startBeat: 0, duration: 4, velocity: 100 }] },
        });
        llmMocks.llmGenerateNotes.mockResolvedValue([{ pitch: 62, startBeat: 4, duration: 2, velocity: 90 }]);
        await executeAppAction({ type: 'completeMidi', payload: { clipId: 'src', direction: 'forward', bars: 1 } });
        await executeAppAction({ type: 'renameTrack', payload: { trackId: 't-other', name: 'Keys Renamed' } });

        expect(clipsOnTrack('t-drums')).toHaveLength(2);
        expect((await undo()).headConsumed).toBe(true);
        expect((await undo()).headConsumed).toBe(true);
        expect(clipsOnTrack('t-drums')).toHaveLength(1);

        // Diverge source clip notes so completeMidi's replayGeneratedMidi redo refuses with conflict.
        const peerNotes = [{ id: 'peer-src-note', pitch: 72, startBeat: 0, duration: 2, velocity: 110 }];
        setNotesForClip('src', peerNotes);

        await redo();
        expect(trackById('t-other')?.name).toBe('Keys Renamed');
        expect(clipsOnTrack('t-drums')).toHaveLength(1);
        expect(midiStore.value?.notesByClipId.src).toEqual(peerNotes);
        expect(
            undoHistoryStore.value?.future.map((entry) => (entry.kind === 'action' ? entry.action.type : entry.kind))
        ).toEqual(['completeMidi']);
        const head = undoHistoryStore.value?.future[0];
        expect(head?.kind === 'action' && head.redoAction?.type).toBe('replayGeneratedMidi');
    });

    it('accepts canonical create-track replay when track ID is free and conflicts when it collides', async () => {
        const sourceClip = addClip({
            id: 'src-create-track',
            trackId: 't-drums',
            startBeat: 0,
            endBeat: 4,
            name: 'Source',
            type: 'midi',
        });
        if (!sourceClip) {
            throw new Error('Expected source clip');
        }
        const sourceNotes = [{ id: 'n-src', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }];
        setNotesForClip(sourceClip.id, sourceNotes);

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
        }).tracks[0]!;
        const action = {
            type: 'replayGeneratedMidi' as const,
            payload: {
                operation: {
                    kind: 'create-track' as const,
                    source: {
                        trackId: 't-drums',
                        clip: {
                            id: sourceClip.id,
                            trackId: sourceClip.trackId,
                            name: sourceClip.name,
                            startBeat: sourceClip.startBeat,
                            endBeat: sourceClip.endBeat,
                            type: 'midi' as const,
                        },
                        notes: sourceNotes,
                    },
                    trackJson: JSON.stringify(canonicalGeneratedTrack),
                    trackIndex: 1,
                    clip: generatedClip,
                    notes: [{ id: 'n-gen', pitch: 36, startBeat: 0, duration: 1, velocity: 100 }],
                },
            },
        };
        const handler = getHandlerMap().replayGeneratedMidi;
        expect(handler?.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(true);
        expect(await handler?.execute(action)).toEqual({ status: 'written' });
        expect(trackById('generated-track')?.clips.map((clip) => clip.id)).toEqual(['generated-clip']);

        // Replace with a colliding peer track holding the same track ID.
        const colliding = createTrack({ id: 'generated-track', name: 'Peer Track', kind: 'midi' });
        setTrackStoreState({
            ...trackStore.value!,
            tracks: [trackById('t-drums')!, colliding],
        });
        const beforeConflictTracks = structuredClone(trackStore.value);
        const beforeConflictMidi = structuredClone(midiStore.value);
        expect(handler?.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(false);
        expect(await handler?.execute(action)).toEqual({ status: 'conflict' });
        expect(trackStore.value).toEqual(beforeConflictTracks);
        expect(midiStore.value).toEqual(beforeConflictMidi);
    });
});
