import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { type Track, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { configureAudioDeviceRuntimeSink } from '#/modules/AudioEngine/useCases';
import { leaveSession } from '#/modules/Collaboration/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import {
    captureUndoHistory,
    clearUndoHistory,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    clearActionHistory,
    createCrdtDoc,
    getCrdtDoc,
    markActionHistoryEntryReverted,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { glutenMeterStore, glutenStore } from '../../../stores/glutenStore';
import { setGlutenParamWithAudio } from '../../../useCases/glutenParamBridge/setGlutenParamWithAudio';
import { GlutenCurve } from '../../components/GlutenCurve';
import { GlutenPanel } from '../GlutenPanel';

const TRACK = 'gluten-track';
const DEVICE = 'gluten-device';
const notifications: NotifyPayload[] = [];

vi.mock('../../components/GlutenCurve', async (importOriginal) => {
    const original = await importOriginal<typeof import('../../components/GlutenCurve')>();
    return { ...original, GlutenCurve: vi.fn(original.GlutenCurve) };
});

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam: vi.fn(),
}));

function rawParameters(): Record<string, number> {
    const root = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root');
    const device = root?.tracks.tracks.find((track) => track.id === TRACK)?.devices.find((item) => item.id === DEVICE);
    if (!device) {
        throw new Error('Missing raw Gluten device');
    }
    return device.parameterValues;
}

function projectedParameters(): Record<string, number> | undefined {
    return trackStore.value?.tracks.find((track) => track.id === TRACK)?.devices.find((item) => item.id === DEVICE)
        ?.parameterValues;
}

beforeEach(async () => {
    fillCommandRegisteredPorts();
    configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
    const bus = createEventBus<{
        'ui.notify': NotifyPayload;
        'ui.confirm': ConfirmPayload;
        'ui.prompt': PromptPayload;
    }>();
    setNotificationEventBus(bus);
    notifications.length = 0;
    bus.on('ui.notify', (payload) => {
        notifications.push(payload);
    });
    setProjectIdentityTransitionDependencies({ leaveCollaborationSession: leaveSession });
    const transition = runProjectLoadTransaction();
    expect(await transition.prepare()).toBe(true);
    expect(transition.activate()).toBe(true);
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('Gluten sparse parameter undo');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    clearHandlerRegistry();
    registerHandlerMap(getArrangementHandlers());
    clearUndoHistory();
    resetActionReplayAuthority();
    setActionHistoryMetadataPort({
        record: recordActionHistoryEntry,
        markReverted: markActionHistoryEntryReverted,
        clear: clearActionHistory,
    });
    projectStore.set({ ...defaultProjectStoreState, createdAt: 100, updatedAt: 100, loading: false });
    trackStore.set({
        tracks: [
            {
                ...createTrack({ id: TRACK, name: 'Gluten', kind: 'audio' }),
                devices: [
                    { id: DEVICE, name: 'Gluten', type: 'gluten', bypassed: false, parameterValues: { mix: 0.6 } },
                ],
            },
        ],
        selectedTrackId: TRACK,
        ghostClips: [],
    });
    glutenStore.set({});
    glutenMeterStore.set({});
    flushAutomergeStorageWrites();
});

afterEach(() => {
    cleanup();
    agentProjectRepairStateStore.set(null);
    registerCrdtStorageRuntime();
    flushAutomergeStorageWrites();
    clearHandlerRegistry();
    setActionHistoryMetadataPort({
        record: () => [],
        markReverted: () => ({ status: 'unavailable' }),
        clear: () => undefined,
    });
});

describe('Gluten sparse parameter undo', () => {
    it('keeps the held Stage 2 preview visible when Undo removes its saved value', async () => {
        act(() => setGlutenParamWithAudio(DEVICE, 'blendAmount', 1));
        await waitFor(() => expect(rawParameters().blendAmount).toBe(1));
        render(<GlutenPanel deviceId={DEVICE} />);
        const stage = screen.getByRole('slider', { name: 'Stage 2' });
        Object.defineProperties(stage, {
            setPointerCapture: { configurable: true, value: vi.fn() },
            releasePointerCapture: { configurable: true, value: vi.fn() },
        });
        fireEvent.pointerDown(stage, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(stage, { pointerId: 1, clientY: 160 });
        const preview = stage.getAttribute('aria-valuenow');
        expect(preview).not.toBe('1');
        expect(preview).not.toBe('0');
        const readout = stage.parentElement?.parentElement;
        const previewText = readout?.textContent;
        await act(() => undo());
        expect(rawParameters()).not.toHaveProperty('blendAmount');
        expect(stage).toHaveAttribute('aria-valuenow', preview!);
        expect(readout?.textContent).toBe(previewText);
        fireEvent.pointerMove(stage, { pointerId: 1, clientY: 170 });
        const final = Number(stage.getAttribute('aria-valuenow'));
        fireEvent.pointerUp(stage, { pointerId: 1 });
        await waitFor(() => expect(rawParameters().blendAmount).toBe(final));
    });

    it('keeps a held Amount preview and its linked curve when Undo removes Stage 2', async () => {
        render(<GlutenPanel deviceId={DEVICE} />);
        const amount = screen.getByRole('slider', { name: 'Amount' });
        const threshold = screen.getByRole('slider', { name: 'Threshold' });
        const ratio = screen.getByRole('slider', { name: 'Ratio' });
        const stage = screen.getByRole('slider', { name: 'Stage 2' });

        Object.defineProperties(amount, {
            setPointerCapture: { configurable: true, value: vi.fn() },
            releasePointerCapture: { configurable: true, value: vi.fn() },
        });
        expect(amount).toHaveAttribute('aria-valuenow', '50');
        fireEvent.pointerDown(amount, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(amount, { pointerId: 1, clientY: 55 });
        fireEvent.pointerUp(amount, { pointerId: 1 });
        await waitFor(() => expect(rawParameters().amount).toBe(80));
        fireEvent.keyDown(stage, { key: 'End' });
        await waitFor(() => expect(rawParameters().blendAmount).toBe(1));

        fireEvent.pointerDown(amount, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(amount, { pointerId: 1, clientY: 130 });
        await waitFor(() => expect(amount).toHaveAttribute('aria-valuenow', '60'));
        expect(threshold).toHaveAttribute('aria-valuenow', '-26');
        expect(ratio).toHaveAttribute('aria-valuenow', '5.6');
        expect(vi.mocked(GlutenCurve).mock.lastCall?.[0]).toMatchObject({ threshold: -26, ratio: 5.6 });

        await act(() => undo());
        expect(rawParameters()).not.toHaveProperty('blendAmount');
        expect(rawParameters().amount).toBe(80);
        expect(amount).toHaveAttribute('aria-valuenow', '60');
        expect(threshold).toHaveAttribute('aria-valuenow', '-26');
        expect(ratio).toHaveAttribute('aria-valuenow', '5.6');
        expect(vi.mocked(GlutenCurve).mock.lastCall?.[0]).toMatchObject({ threshold: -26, ratio: 5.6 });

        fireEvent.pointerUp(amount, { pointerId: 1 });
    });

    it('rehydrates a refused saved value on the next successful edit', async () => {
        act(() => setGlutenParamWithAudio(DEVICE, 'attack', 20));
        await waitFor(() => expect(rawParameters().attack).toBe(20));
        render(<GlutenPanel deviceId={DEVICE} />);
        const attack = screen.getByRole('slider', { name: 'Attack' });
        expect(attack).toHaveAttribute('aria-valuenow', '20');
        act(() => {
            agentProjectRepairStateStore.set({
                status: 'repair-required',
                detectedRevision: 'diagnostic',
                audioGraphValid: true,
                projectInvariantsValid: false,
                inspectionAvailable: true,
                rawProjectRetained: true,
                repairCandidates: [],
            });
            setGlutenParamWithAudio(DEVICE, 'attack', 30);
        });
        await waitFor(() => expect(notifications.some((notice) => notice.level === 'warning')).toBe(true));
        expect(rawParameters().attack).toBe(20);
        expect(attack).toHaveAttribute('aria-valuenow', '30');
        act(() => {
            agentProjectRepairStateStore.set(null);
            setGlutenParamWithAudio(DEVICE, 'mix', 0.2);
        });
        await waitFor(() => expect(rawParameters().mix).toBe(0.2));
        expect(projectedParameters()).toEqual(rawParameters());
        await waitFor(() => expect(attack).toHaveAttribute('aria-valuenow', '20'));
    });

    it('restores Stage 2 on the mounted panel when Undo removes its first stored value', async () => {
        render(<GlutenPanel deviceId={DEVICE} />);
        const stage = screen.getByRole('slider', { name: 'Stage 2' });
        expect(stage).toHaveAttribute('aria-valuenow', '0');
        expect(rawParameters()).toEqual({ mix: 0.6 });

        fireEvent.keyDown(stage, { key: 'End' });
        await waitFor(() => expect(rawParameters().blendAmount).toBe(1));
        expect(projectedParameters()).toEqual(rawParameters());
        expect(captureUndoHistory().past).toHaveLength(1);

        await act(() => undo());
        expect(rawParameters()).toEqual({ mix: 0.6 });
        expect(projectedParameters()).toEqual(rawParameters());
        await waitFor(() => expect(stage).toHaveAttribute('aria-valuenow', '0'));

        await act(() => redo());
        expect(rawParameters()).toEqual({ mix: 0.6, blendAmount: 1 });
        expect(projectedParameters()).toEqual(rawParameters());
        await waitFor(() => expect(stage).toHaveAttribute('aria-valuenow', '1'));
    });
});
