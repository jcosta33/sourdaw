import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { Container } from '#/infra/di/Container';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, markerStore, trackStore } from '#/modules/Arrangement/stores';
import { addClip, createTrack, setArrangementEventBus, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { clearHandlerRegistry, macroStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    registerProductionCommandHandlers,
    redo,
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
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { midiStore } from '../../../stores/midiStore';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

// Audit #4591 — the palette's Humanize Notes records an undo entry with no
// inverse. Real production handlers, stores, dispatch and undo machinery.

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

describe('humanizeNotes undo', () => {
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
        resetCrdtProjectAuthority('humanize undo integration');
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

    it('restores the humanized notes instead of undoing the edit made before it', async () => {
        const clip = addClip({
            id: 'clip-groove',
            trackId: 't-drums',
            startBeat: 0,
            endBeat: 4,
            name: 'Groove',
            type: 'midi',
        });
        if (clip === null) {
            throw new Error('Expected MIDI clip fixture');
        }
        const original = [0, 1, 2, 3].map((startBeat, index) => ({
            id: `note-${String(index)}`,
            pitch: 36,
            startBeat,
            duration: 0.5,
            velocity: 100,
            channel: 0,
        }));
        midiStore.set({ ...midiStore.value!, notesByClipId: { 'clip-groove': original } });
        flushAutomergeStorageWrites();

        await executeAppAction({ type: 'setTrackColor', payload: { trackId: 't-drums', color: '#222222' } });
        await executeAppAction({ type: 'humanizeNotes', payload: { clipId: 'clip-groove', amount: 0.3 } });
        const humanized = midiStore.value?.notesByClipId['clip-groove']?.map((note) => note.startBeat);
        expect(humanized).not.toEqual([0, 1, 2, 3]);

        await undo();

        expect.soft(midiStore.value?.notesByClipId['clip-groove']?.map((note) => note.startBeat)).toEqual([0, 1, 2, 3]);
        expect.soft(trackStore.value?.tracks.find((track) => track.id === 't-drums')?.color).toBe('#222222');
    });

    it('leaves the clip unchanged for an explicitly empty selection', async () => {
        const clip = addClip({
            id: 'clip-empty-selection',
            trackId: 't-drums',
            startBeat: 0,
            endBeat: 4,
            name: 'Phrase',
            type: 'midi',
        });
        if (clip === null) {
            throw new Error('Expected MIDI clip fixture');
        }
        const original = [{ id: 'note', pitch: 60, startBeat: 1, duration: 0.5, velocity: 80 }];
        midiStore.set({ ...midiStore.value!, notesByClipId: { 'clip-empty-selection': original } });
        flushAutomergeStorageWrites();

        await executeAppAction({
            type: 'humanizeNotes',
            payload: { clipId: 'clip-empty-selection', amount: 1, seed: 17, noteIds: [] },
        });
        expect(midiStore.value?.notesByClipId['clip-empty-selection']).toEqual(original);
    });

    it('keeps an existing negative selected start at zero timing strength', async () => {
        const clip = addClip({
            id: 'clip-negative',
            trackId: 't-drums',
            startBeat: 0,
            endBeat: 4,
            name: 'Phrase',
            type: 'midi',
        });
        if (clip === null) {
            throw new Error('Expected MIDI clip fixture');
        }
        const original = [{ id: 'note', pitch: 60, startBeat: -2, duration: 0.5, velocity: 80 }];
        midiStore.set({ ...midiStore.value!, notesByClipId: { 'clip-negative': original } });
        flushAutomergeStorageWrites();

        await executeAppAction({
            type: 'humanizeNotes',
            payload: { clipId: 'clip-negative', amount: 0, seed: 17, noteIds: ['note'] },
        });
        expect(midiStore.value?.notesByClipId['clip-negative']).toEqual(original);
    });

    it('humanizes a selected rising phrase deterministically and replays it through history', async () => {
        const clip = addClip({
            id: 'clip-phrase',
            trackId: 't-drums',
            startBeat: 0,
            endBeat: 4,
            name: 'Phrase',
            type: 'midi',
        });
        if (clip === null) {
            throw new Error('Expected MIDI clip fixture');
        }
        const original = [
            { id: 'high', pitch: 72, startBeat: 2, duration: 0.5, velocity: 80 },
            { id: 'untouched', pitch: 48, startBeat: 0.001, duration: 0.75, velocity: 70, probability: 81, channel: 2 },
            { id: 'low', pitch: 60, startBeat: 0.5, duration: 0.5, velocity: 80 },
            { id: 'middle', pitch: 66, startBeat: 1, duration: 0.5, velocity: 80 },
        ];
        midiStore.set({ ...midiStore.value!, notesByClipId: { 'clip-phrase': original } });
        flushAutomergeStorageWrites();

        await executeAppAction({ type: 'setTrackColor', payload: { trackId: 't-drums', color: '#222222' } });
        const payload = { clipId: 'clip-phrase', amount: 1, seed: 17, noteIds: ['low', 'middle', 'high'] };
        await executeAppAction({ type: 'humanizeNotes', payload });
        const first = structuredClone(midiStore.value!.notesByClipId['clip-phrase']!);
        expect(first.find((note) => note.id === 'untouched')).toEqual(original[1]);

        const low = first.find((note) => note.id === 'low')!;
        const middle = first.find((note) => note.id === 'middle')!;
        const high = first.find((note) => note.id === 'high')!;
        expect(low.velocity).toBeLessThan(middle.velocity);
        expect(middle.velocity).toBeLessThan(high.velocity);
        for (const note of [low, middle, high]) {
            const source = original.find((entry) => entry.id === note.id)!;
            expect(Math.abs(note.startBeat - source.startBeat)).toBeLessThanOrEqual(payload.amount * 0.125);
        }

        await undo();
        expect(midiStore.value?.notesByClipId['clip-phrase']).toEqual(original);
        expect(trackStore.value?.tracks.find((track) => track.id === 't-drums')?.color).toBe('#222222');
        await redo();
        expect(midiStore.value?.notesByClipId['clip-phrase']).toEqual(first);

        await undo();
        await executeAppAction({ type: 'humanizeNotes', payload });
        expect(midiStore.value?.notesByClipId['clip-phrase']).toEqual(first);

        await undo();
        expect(midiStore.value?.notesByClipId['clip-phrase']).toEqual(original);
        await executeAppAction({ type: 'humanizeNotes', payload: { ...payload, seed: 18 } });
        const second = midiStore.value!.notesByClipId['clip-phrase']!;
        expect(second.find((note) => note.id === 'untouched')).toEqual(original[1]);
        expect(second.filter((note) => payload.noteIds.includes(note.id)).map((note) => note.startBeat)).not.toEqual(
            first.filter((note) => payload.noteIds.includes(note.id)).map((note) => note.startBeat)
        );
    });
});
