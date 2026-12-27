import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, markerStore, trackStore, type Track } from '#/modules/Arrangement/stores';
import {
    createTrack,
    setArrangementEventBus,
    setTrackStoreState,
    toggleInlineEditing,
    updateClip,
} from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { clearHandlerRegistry, macroStore, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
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
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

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

function trackClips(trackName: string): Track['clips'] {
    return trackStore.value?.tracks.find((track) => track.name === trackName)?.clips ?? [];
}

function firstGeneratedClip(trackName: string): Track['clips'][number] {
    const clip = trackClips(trackName)[0];
    if (!clip) {
        throw new Error(`Expected a generated clip on track "${trackName}"`);
    }
    return clip;
}

describe('generated MIDI undo after opening inline editor (#8188)', () => {
    let unsubscribeFromNotifications: () => void = () => undefined;

    beforeEach(() => {
        Container.clear();
        fillAudioEngineToken();
        const notificationEventBus = createEventBus<NotificationEvents>();
        unsubscribeFromNotifications = notificationEventBus.on('ui.notify', () => undefined);
        setNotificationEventBus(notificationEventBus);
        setArrangementEventBus(createEventBus<ArrangementTrackEvents>());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('generated midi inline editing undo integration');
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

    it('undoes a generated MIDI clip on an existing track after opening the inline editor', async () => {
        await executeAppAction({
            type: 'generateDrumPattern',
            payload: { style: 'rock', bars: 2, density: 0.5, seed: 42 },
        });
        const clip = firstGeneratedClip('Drums');
        expect((midiStore.value?.notesByClipId[clip.id] ?? []).length).toBeGreaterThan(0);
        expect(undoHistoryStore.value?.past).toHaveLength(1);

        toggleInlineEditing(clip.id);
        flushAutomergeStorageWrites();
        expect(firstGeneratedClip('Drums').isInlineEditing).toBe(true);

        const undone = await undo();
        expect(undone.headConsumed).toBe(true);
        expect(trackClips('Drums')).toHaveLength(0);
        expect(midiStore.value?.notesByClipId[clip.id] ?? []).toHaveLength(0);
    });

    it('undoes a generated MIDI clip on an existing track after opening and closing the inline editor', async () => {
        await executeAppAction({
            type: 'generateDrumPattern',
            payload: { style: 'rock', bars: 2, density: 0.5, seed: 42 },
        });
        const clip = firstGeneratedClip('Drums');

        toggleInlineEditing(clip.id);
        toggleInlineEditing(clip.id);
        flushAutomergeStorageWrites();
        expect(firstGeneratedClip('Drums').isInlineEditing).toBe(false);

        const undone = await undo();
        expect(undone.headConsumed).toBe(true);
        expect(trackClips('Drums')).toHaveLength(0);
    });

    it('undoes an auto-created MIDI track after opening the inline editor on its generated clip', async () => {
        setTrackStoreState({ ...defaultTrackState, tracks: [] });

        await executeAppAction({
            type: 'generateDrumPattern',
            payload: { style: 'rock', bars: 2, density: 0.5, seed: 42 },
        });
        expect(trackStore.value?.tracks.map((track) => track.name)).toEqual(['Drums (rock)']);
        const clip = firstGeneratedClip('Drums (rock)');

        toggleInlineEditing(clip.id);
        flushAutomergeStorageWrites();
        expect(firstGeneratedClip('Drums (rock)').isInlineEditing).toBe(true);

        const undone = await undo();
        expect(undone.headConsumed).toBe(true);
        expect(trackStore.value?.tracks).toHaveLength(0);
    });

    it('refuses undo when opening the inline editor is combined with a real clip edit', async () => {
        await executeAppAction({
            type: 'generateDrumPattern',
            payload: { style: 'rock', bars: 2, density: 0.5, seed: 42 },
        });
        const clip = firstGeneratedClip('Drums');

        toggleInlineEditing(clip.id);
        updateClip(clip.id, (current) => ({ ...current, name: 'Edited by user' }));
        flushAutomergeStorageWrites();
        expect(firstGeneratedClip('Drums').isInlineEditing).toBe(true);

        const undone = await undo();
        expect(undone.headConsumed).toBe(false);
        expect(trackClips('Drums')).toHaveLength(1);
    });

    it('refuses undo when opening the inline editor is combined with a real MIDI note edit', async () => {
        await executeAppAction({
            type: 'generateDrumPattern',
            payload: { style: 'rock', bars: 2, density: 0.5, seed: 42 },
        });
        const clip = firstGeneratedClip('Drums');
        const notes = midiStore.value?.notesByClipId[clip.id] ?? [];
        expect(notes.length).toBeGreaterThan(0);

        toggleInlineEditing(clip.id);
        midiStore.set({
            ...midiStore.value!,
            notesByClipId: {
                ...midiStore.value!.notesByClipId,
                [clip.id]: notes.map((note, index) => (index === 0 ? { ...note, pitch: note.pitch + 1 } : note)),
            },
        });
        flushAutomergeStorageWrites();
        expect(firstGeneratedClip('Drums').isInlineEditing).toBe(true);

        const undone = await undo();
        expect(undone.headConsumed).toBe(false);
        expect(trackClips('Drums')).toHaveLength(1);
    });
});
