import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, markerStore, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, setArrangementEventBus, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { clearHandlerRegistry, macroStore, undoHistoryStore } from '#/modules/Command/stores';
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
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { cvGateStore, defaultCvGateState, type CvOutputChannel } from '../../../stores/cvGate';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

// #4615 — Add CV Pitch/Gate Output recorded an inverse-less undo entry, so undo
// skipped it and reverted the previous unrelated edit instead. Real production
// handlers, stores, dispatch and undo machinery.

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

function outputsOnChannel(channel: number): CvOutputChannel[] {
    return cvGateStore.value?.outputs.filter((output) => output.outputChannel === channel) ?? [];
}

function trackColor(): string | undefined {
    return trackStore.value?.tracks.find((track) => track.id === 't-drums')?.color;
}

describe('CV/Gate output undo', () => {
    let notifications: NotifyPayload[] = [];
    let unsubscribeFromNotifications: () => void = () => undefined;

    beforeEach(() => {
        Container.clear();
        const notificationEventBus = createEventBus<NotificationEvents>();
        notifications = [];
        unsubscribeFromNotifications = notificationEventBus.on('ui.notify', (notification) => {
            notifications.push(notification);
        });
        setNotificationEventBus(notificationEventBus);
        setArrangementEventBus(createEventBus<ArrangementTrackEvents>());
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('cv output undo integration');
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
        cvGateStore.set(structuredClone(defaultCvGateState));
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
        cvGateStore.set(structuredClone(defaultCvGateState));
        markerStore.set({ markers: [], sections: [] });
        midiStore.set({ probabilitySeed: 1, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        unsubscribeFromNotifications();
        unsubscribeFromNotifications = () => undefined;
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('undoes addCvOutput instead of the edit made before it', async () => {
        await executeAppAction({ type: 'setTrackColor', payload: { trackId: 't-drums', color: '#222222' } });
        await executeAppAction({ type: 'addCvOutput', payload: { name: 'Gate 1', channel: 5, type: 'gate' } });
        expect(outputsOnChannel(5)).toHaveLength(1);

        await undo();

        expect.soft(outputsOnChannel(5)).toHaveLength(0);
        expect.soft(trackColor()).toBe('#222222');
    });

    it('records no entry when the channel is already occupied, so undo reverts the earlier edit', async () => {
        const seeded: CvOutputChannel = {
            id: 'cv-seeded',
            name: 'Existing',
            outputChannel: 5,
            type: 'gate',
            minVoltage: 0,
            maxVoltage: 5,
            value: 0,
            active: true,
        };
        cvGateStore.set({ ...structuredClone(defaultCvGateState), outputs: [seeded] });
        const colorBefore = trackColor();
        await executeAppAction({ type: 'setTrackColor', payload: { trackId: 't-drums', color: '#222222' } });
        // The use case refuses a duplicate channel silently — no undo entry may
        // exist above the color edit, or undo would target the seeded output.
        await executeAppAction({ type: 'addCvOutput', payload: { name: 'Gate 1', channel: 5, type: 'gate' } });

        await undo();

        expect.soft(trackColor()).toBe(colorBefore);
        expect.soft(outputsOnChannel(5).map((output) => output.id)).toEqual(['cv-seeded']);
    });

    it('round-trips Undo -> Redo -> Undo with the exact same output id', async () => {
        await executeAppAction({ type: 'addCvOutput', payload: { name: 'Pitch 1', channel: 1, type: 'cv-pitch' } });
        const addedId = outputsOnChannel(1)[0]?.id;
        expect(addedId).toBeTruthy();

        await undo();
        expect(outputsOnChannel(1)).toHaveLength(0);

        await redo();
        expect(outputsOnChannel(1).map((output) => output.id)).toEqual([addedId]);

        await undo();
        expect(outputsOnChannel(1)).toHaveLength(0);
    });

    it('refuses Undo with conflict when a collaborator edits the added output', async () => {
        await executeAppAction({ type: 'addCvOutput', payload: { name: 'Gate 1', channel: 2, type: 'gate' } });
        const state = cvGateStore.value!;
        const collaboratorOutput: CvOutputChannel = { ...state.outputs[0]!, name: 'Collaborator Gate', value: 5 };
        cvGateStore.set({ ...state, outputs: [collaboratorOutput] });
        const pastBefore = undoHistoryStore.value?.past.length ?? 0;

        const result = await undo({ stepOverConflicts: false });

        expect(result).toEqual({ headConsumed: false });
        expect(undoHistoryStore.value?.past).toHaveLength(pastBefore);
        expect(undoHistoryStore.value?.future).toHaveLength(0);
        expect(notifications).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    level: 'warning',
                    message: expect.stringContaining('project state has changed'),
                }),
            ])
        );
        expect(cvGateStore.value?.outputs).toEqual([collaboratorOutput]);
    });

    it('refuses Undo with conflict when a collaborator deletes the added output', async () => {
        await executeAppAction({ type: 'addCvOutput', payload: { name: 'Gate 1', channel: 2, type: 'gate' } });
        cvGateStore.set({ ...cvGateStore.value!, outputs: [] });
        const pastBefore = undoHistoryStore.value?.past.length ?? 0;

        const result = await undo({ stepOverConflicts: false });

        expect(result).toEqual({ headConsumed: false });
        expect(undoHistoryStore.value?.past).toHaveLength(pastBefore);
        expect(undoHistoryStore.value?.future).toHaveLength(0);
        expect(notifications).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    level: 'warning',
                    message: expect.stringContaining('project state has changed'),
                }),
            ])
        );
        expect(cvGateStore.value?.outputs).toEqual([]);
    });

    it('refuses Redo with conflict when a collaborator occupies the channel after Undo', async () => {
        await executeAppAction({ type: 'addCvOutput', payload: { name: 'Trigger 1', channel: 3, type: 'trigger' } });
        await undo();
        expect(outputsOnChannel(3)).toHaveLength(0);
        const pastBefore = undoHistoryStore.value?.past.length ?? 0;
        const futureBefore = undoHistoryStore.value?.future.length ?? 0;
        expect(futureBefore).toBe(1);

        const collaboratorOutput: CvOutputChannel = {
            id: 'cv-collaborator',
            name: 'Peer Clock',
            outputChannel: 3,
            type: 'clock',
            minVoltage: 0,
            maxVoltage: 5,
            value: 0,
            active: true,
        };
        cvGateStore.set({ ...cvGateStore.value!, outputs: [collaboratorOutput] });

        await redo();

        expect(undoHistoryStore.value?.past).toHaveLength(pastBefore);
        expect(undoHistoryStore.value?.future).toHaveLength(futureBefore);
        expect(notifications).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    level: 'warning',
                    message: expect.stringContaining('project state has changed'),
                }),
            ])
        );
        expect(cvGateStore.value?.outputs).toEqual([collaboratorOutput]);
    });
});
