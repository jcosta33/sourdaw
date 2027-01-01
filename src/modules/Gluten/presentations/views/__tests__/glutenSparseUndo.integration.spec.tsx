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

import { getGlutenState, glutenMeterStore, glutenStore } from '../../../stores/glutenStore';
import { glutenPreviewLedger } from '../../../useCases/glutenParamBridge/glutenParamPreviewLedger';
import { GlutenPanel } from '../GlutenPanel';

const TRACK = 'gluten-track';
const DEVICE = 'gluten-device';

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

function mockPointerCapture(element: HTMLElement): void {
    Object.defineProperties(element, {
        setPointerCapture: { configurable: true, value: vi.fn() },
        releasePointerCapture: { configurable: true, value: vi.fn() },
    });
}

function curvePathData(container: HTMLElement, slot: 'curve-threshold' | 'curve-line'): string {
    const path = container.querySelector(`[data-slot="${slot}"]`);
    if (!(path instanceof SVGElement)) {
        throw new TypeError(`Missing curve element [data-slot="${slot}"]`);
    }
    const d = path.getAttribute('d');
    if (!d) {
        throw new Error(`Missing d attribute on [data-slot="${slot}"]`);
    }
    return d;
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
    glutenPreviewLedger.reset();
    glutenStore.set({});
    glutenMeterStore.set({});
    flushAutomergeStorageWrites();
});

afterEach(() => {
    cleanup();
    glutenPreviewLedger.reset();
    glutenStore.set({});
    glutenMeterStore.set({});
    clearUndoHistory();
    resetActionReplayAuthority();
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
    it('restores Stage 2 on the mounted panel when Undo removes its first stored value', async () => {
        render(<GlutenPanel deviceId={DEVICE} />);
        const thenInto = screen.getByRole('combobox', { name: 'Then into' });
        expect(thenInto).toHaveValue('');
        expect(screen.queryByRole('spinbutton', { name: 'Second stage amount' })).toBeNull();
        expect(rawParameters()).toEqual({ mix: 0.6 });

        fireEvent.change(thenInto, { target: { value: 'opto' } });
        await waitFor(() => expect(rawParameters()).toEqual({ mix: 0.6, blendTopology: 1, blendAmount: 1 }));
        expect(projectedParameters()).toEqual(rawParameters());
        expect(thenInto).toHaveValue('opto');
        expect(screen.getByRole('spinbutton', { name: 'Second stage amount' })).toHaveAttribute('aria-valuenow', '100');
        expect(new Set(captureUndoHistory().past.map((entry) => entry.groupId)).size).toBe(1);

        await act(() => undo());
        expect(rawParameters()).toEqual({ mix: 0.6 });
        expect(projectedParameters()).toEqual(rawParameters());
        await waitFor(() => expect(thenInto).toHaveValue(''));
        expect(screen.queryByRole('spinbutton', { name: 'Second stage amount' })).toBeNull();

        await act(() => redo());
        expect(rawParameters()).toEqual({ mix: 0.6, blendTopology: 1, blendAmount: 1 });
        expect(projectedParameters()).toEqual(rawParameters());
        await waitFor(() => expect(thenInto).toHaveValue('opto'));
        expect(screen.getByRole('spinbutton', { name: 'Second stage amount' })).toHaveAttribute('aria-valuenow', '100');
    });

    it('keeps a held Amount preview, linked Threshold/Ratio, and transfer curve when Undo removes Stage 2', async () => {
        const { container } = render(<GlutenPanel deviceId={DEVICE} />);
        const amount = screen.getByRole('slider', { name: 'Amount' });
        const threshold = screen.getByRole('slider', { name: 'Threshold' });
        const ratio = screen.getByRole('slider', { name: 'Ratio' });
        const thenInto = screen.getByRole('combobox', { name: 'Then into' });

        mockPointerCapture(amount);
        expect(amount).toHaveAttribute('aria-valuenow', '50');
        fireEvent.pointerDown(amount, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(amount, { pointerId: 1, clientY: 55 });
        fireEvent.pointerUp(amount, { pointerId: 1 });
        await waitFor(() => expect(rawParameters().amount).toBe(80));
        const thresholdPathAt80 = curvePathData(container, 'curve-threshold');
        const linePathAt80 = curvePathData(container, 'curve-line');

        fireEvent.change(thenInto, { target: { value: 'opto' } });
        await waitFor(() => expect(rawParameters().blendAmount).toBe(1));

        fireEvent.pointerDown(amount, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(amount, { pointerId: 1, clientY: 130 });
        await waitFor(() => expect(amount).toHaveAttribute('aria-valuenow', '60'));
        expect(threshold).toHaveAttribute('aria-valuenow', '-26');
        expect(ratio).toHaveAttribute('aria-valuenow', '5.6');
        const thresholdPathAt60 = curvePathData(container, 'curve-threshold');
        const linePathAt60 = curvePathData(container, 'curve-line');
        expect(thresholdPathAt60).not.toBe(thresholdPathAt80);
        expect(linePathAt60).not.toBe(linePathAt80);

        await act(() => undo());
        expect(rawParameters()).not.toHaveProperty('blendAmount');
        expect(rawParameters()).not.toHaveProperty('blendTopology');
        expect(rawParameters().amount).toBe(80);
        expect(thenInto).toHaveValue('');
        expect(amount).toHaveAttribute('aria-valuenow', '60');
        expect(threshold).toHaveAttribute('aria-valuenow', '-26');
        expect(ratio).toHaveAttribute('aria-valuenow', '5.6');
        expect(curvePathData(container, 'curve-threshold')).toBe(thresholdPathAt60);
        expect(curvePathData(container, 'curve-line')).toBe(linePathAt60);

        fireEvent.pointerUp(amount, { pointerId: 1 });
        await waitFor(() => expect(rawParameters().amount).toBe(60));
    });

    it('keeps a held Attack preview visible and commits it on release when Undo removes Stage 2', async () => {
        render(<GlutenPanel deviceId={DEVICE} />);
        const attack = screen.getByRole('slider', { name: 'Attack' });
        const thenInto = screen.getByRole('combobox', { name: 'Then into' });

        mockPointerCapture(attack);
        expect(attack).toHaveAttribute('aria-valuenow', '10');
        fireEvent.change(thenInto, { target: { value: 'opto' } });
        await waitFor(() => expect(rawParameters().blendAmount).toBe(1));

        fireEvent.pointerDown(attack, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(attack, { pointerId: 1, clientY: 70 });
        await waitFor(() => expect(attack.getAttribute('aria-valuenow')).not.toBe('10'));
        const previewAttack = attack.getAttribute('aria-valuenow');
        if (!previewAttack) {
            throw new Error('Expected Attack preview value');
        }
        const previewAttackValue = Number(previewAttack);
        expect(rawParameters()).not.toHaveProperty('attack');

        await act(() => undo());
        expect(rawParameters()).not.toHaveProperty('blendAmount');
        expect(rawParameters()).not.toHaveProperty('blendTopology');
        expect(thenInto).toHaveValue('');
        expect(attack).toHaveAttribute('aria-valuenow', previewAttack);
        expect(getGlutenState(DEVICE).patch.attack).toBe(previewAttackValue);

        fireEvent.pointerUp(attack, { pointerId: 1 });
        await waitFor(() => expect(rawParameters().attack).toBe(previewAttackValue));
        expect(projectedParameters()?.attack).toBe(previewAttackValue);
    });
});
