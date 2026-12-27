import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, markerStore, trackStore, type Track } from '#/modules/Arrangement/stores';
import { createTrack, setArrangementEventBus, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { automationStore, modulationStore } from '#/modules/Automation/stores';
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

function makeLfoModulator(input: {
    id: string;
    trackId: string;
    targetTrackId: string;
}): NonNullable<typeof modulationStore.value>['modulators'][number] {
    return {
        id: input.id,
        name: 'LFO 1',
        trackId: input.trackId,
        kind: 'lfo',
        config: { kind: 'lfo', waveform: 'sine', rate: 1, sync: true, phase: 0, depth: 1 },
        mappings: [
            {
                targetTrackId: input.targetTrackId,
                targetDeviceId: 'dev-target',
                targetParamId: 'gain',
                amount: 0.5,
            },
        ],
        enabled: true,
    };
}

describe('autoOrganizeProject external modulation reference guards', () => {
    let savedModulation: typeof modulationStore.value = null;
    let unsubscribeFromNotifications: () => void = () => undefined;

    beforeEach(() => {
        Container.clear();
        fillCommandRegisteredPorts();
        fillAudioEngineToken();
        savedModulation = modulationStore.value ? structuredClone(modulationStore.value) : null;
        const notificationEventBus = createEventBus<NotificationEvents>();
        unsubscribeFromNotifications = notificationEventBus.on('ui.notify', () => undefined);
        setNotificationEventBus(notificationEventBus);
        setArrangementEventBus(createEventBus<ArrangementTrackEvents>());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('autoOrganizeProject modulation reference guards');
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
        modulationStore.set({ modulators: [] });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        markerStore.set({ markers: [], sections: [] });
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [
                { ...createTrack({ id: 't-1', name: 'Track 1', kind: 'midi' }), color: '#111111' },
                { ...createTrack({ id: 't-2', name: 'Track 2', kind: 'midi' }), color: '#222222' },
            ],
            selectedTrackId: 't-1',
        });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        setTrackStoreState(structuredClone(defaultTrackState));
        modulationStore.set(savedModulation ?? { modulators: [] });
        savedModulation = null;
        unsubscribeFromNotifications();
        unsubscribeFromNotifications = () => undefined;
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('conflicts on undo when a modulator is owned by a created folder', async () => {
        await executeAppAction({
            type: 'autoOrganizeProject',
            payload: { tracks: [{ trackId: 't-1', folderName: 'Drums' }] },
        });
        const folder = trackStore.value?.tracks.find((track) => track.kind === 'folder');
        if (!folder) {
            throw new Error('Expected created Drums folder');
        }

        modulationStore.set({
            modulators: [makeLfoModulator({ id: 'mod-owner', trackId: folder.id, targetTrackId: 't-2' })],
        });
        const beforeTracks = structuredClone(trackStore.value);
        const beforeModulation = structuredClone(modulationStore.value);
        const beforePast = structuredClone(undoHistoryStore.value?.past);

        const result = await undo({ stepOverConflicts: false });
        expect(result.headConsumed).toBe(false);
        expect(trackById(folder.id)).toBeDefined();
        expect(trackStore.value).toEqual(beforeTracks);
        expect(modulationStore.value).toEqual(beforeModulation);
        expect(undoHistoryStore.value?.past).toEqual(beforePast);
    });

    it('conflicts on undo when a cross-track modulation mapping targets a created folder', async () => {
        await executeAppAction({
            type: 'autoOrganizeProject',
            payload: { tracks: [{ trackId: 't-1', folderName: 'Drums' }] },
        });
        const folder = trackStore.value?.tracks.find((track) => track.kind === 'folder');
        if (!folder) {
            throw new Error('Expected created Drums folder');
        }

        modulationStore.set({
            modulators: [makeLfoModulator({ id: 'mod-target', trackId: 't-2', targetTrackId: folder.id })],
        });
        const beforeTracks = structuredClone(trackStore.value);
        const beforeModulation = structuredClone(modulationStore.value);
        const beforePast = structuredClone(undoHistoryStore.value?.past);

        const result = await undo({ stepOverConflicts: false });
        expect(result.headConsumed).toBe(false);
        expect(trackById(folder.id)).toBeDefined();
        expect(trackStore.value).toEqual(beforeTracks);
        expect(modulationStore.value).toEqual(beforeModulation);
        expect(undoHistoryStore.value?.past).toEqual(beforePast);
    });
});
