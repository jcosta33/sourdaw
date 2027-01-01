import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { type Track, trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, persistBridgedDeviceParameter } from '#/modules/Arrangement/useCases';
import { initEngineDeviceCollaborators, readAudioEngine, updateDeviceParam } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import { agentProjectRepairStateStore, captureProjectIdentity } from '#/modules/CrdtDocument/stores';
import {
    createCrdtDoc,
    getCrdtDoc,
    mutateCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    transactSnapshot,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { DEFAULT_PATCH } from '../../../models/BacteriaPatch';
import { bacteriaStore, setBacteriaSnapshotValues } from '../../../stores/bacteriaStore';
import { applyBacteriaMorphWithAudio } from '../../../useCases/bacteriaParamBridge/applyBacteriaMorph';
import { bacteriaParameterPersistencePort } from '../../../useCases/bacteriaParameterPersistencePort';
import { BacteriaPanel } from '../BacteriaPanel';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

const DEVICE_ID = 'bacteria-input';
const OTHER_DEVICE_ID = 'other-bacteria-input';
const TRACK_ID = 'input-track';
const INPUT = 'inputGain';

const notices = vi.fn<(notice: NotifyPayload) => void>();
const engineWrites = vi.fn<(trackId: string, deviceId: string, paramId: string, value: number) => void>();

function observeDeviceController(): void {
    const wire = vi.spyOn(readAudioEngine(), 'setUseCaseDeviceCollaborators');
    initEngineDeviceCollaborators();
    const collaborators = wire.mock.calls[0]?.[0];
    if (!collaborators) {
        throw new Error('Expected the AudioEngine parameter receipt wiring');
    }
    // Replace the hardware-facing controller while retaining the real
    // producer receipt that TrackNode publishes for an applied value.
    vi.spyOn(readAudioEngine(), 'updateDeviceParam').mockImplementation((trackId, deviceId, paramId, value) => {
        const complete = collaborators.captureParameterWriteReceipt(trackId, deviceId, paramId).begin();
        engineWrites(trackId, deviceId, paramId, value);
        complete();
    });
}

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function bacteriaTrack(parameterValues: Record<string, number> = {}): Track {
    return {
        id: TRACK_ID,
        name: 'Guitar',
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#00ff88',
        clips: [],
        devices: [
            {
                id: DEVICE_ID,
                name: 'Bacteria',
                type: 'bacteria',
                bypassed: false,
                parameterValues,
            },
            {
                id: OTHER_DEVICE_ID,
                name: 'Bacteria',
                type: 'bacteria',
                bypassed: false,
                parameterValues: { [INPUT]: -6 },
            },
        ],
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
        midiFx: [],
    };
}

function rawParameterValues(deviceId = DEVICE_ID): Record<string, number> {
    flushAutomergeStorageWrites();
    const root = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root');
    const device = root?.tracks.tracks
        .find((track) => track.id === TRACK_ID)
        ?.devices.find((entry) => entry.id === deviceId);
    if (!device) {
        throw new Error('Expected the Bacteria device in the raw project document');
    }
    return device.parameterValues;
}

function projectedParameterValues(): Record<string, number> | undefined {
    return trackStore.value?.tracks[0]?.devices.find((device) => device.id === DEVICE_ID)?.parameterValues;
}

function inputKnob(name = 'Input'): HTMLElement {
    const knob = screen.getByRole('slider', { name });
    Object.defineProperties(knob, {
        setPointerCapture: { configurable: true, value: vi.fn() },
        releasePointerCapture: { configurable: true, value: vi.fn() },
    });
    return knob;
}

function undoDepth(): number {
    return undoStore.value?.past.length ?? 0;
}

function inputWrites(): number[] {
    return engineWrites.mock.calls
        .filter(([trackId, deviceId, paramId]) => trackId === TRACK_ID && deviceId === DEVICE_ID && paramId === INPUT)
        .map(([, , , value]) => value);
}

function startDrag(knob: HTMLElement): void {
    fireEvent.pointerDown(knob, { button: 0, pointerId: 1, clientY: 100 });
    fireEvent.pointerMove(knob, { pointerId: 1, clientY: 75 });
}

async function whileSnapshotHeld(run: () => void, beforeUnlock?: (transaction: object) => void): Promise<void> {
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const snapshot = transactSnapshot(async (transaction) => {
        entered.resolve();
        await resume.promise;
        beforeUnlock?.(transaction);
    });
    await entered.promise;
    try {
        run();
    } finally {
        await act(async () => {
            resume.resolve();
            await snapshot;
        });
    }
}

function publishPeerInput(transaction: object, value: number): void {
    mutateCrdtDoc<{ tracks: { tracks: Track[] } }>({
        id: 'root',
        snapshotTransaction: transaction,
        changeFn: (doc) => {
            const device = doc.tracks.tracks
                .find((track) => track.id === TRACK_ID)
                ?.devices.find((entry) => entry.id === DEVICE_ID);
            if (!device) {
                throw new Error('Expected the Bacteria device before the peer write');
            }
            device.parameterValues[INPUT] = value;
        },
    });
    trackStore.hydrate({ keepLocalRuntimeState: true });
}

function queueKeyboardThenRelease(knob: HTMLElement): void {
    fireEvent.keyDown(knob, { key: 'ArrowUp' });
    startDrag(knob);
    fireEvent.pointerUp(knob, { pointerId: 1 });
    expect(knob).toHaveAttribute('aria-valuenow', '8.5');
    expect(inputWrites()).toEqual([0.5]);
    expect(projectedParameterValues()).not.toHaveProperty(INPUT);
    expect(undoDepth()).toBe(0);
}

describe('Bacteria panel parameter writes', () => {
    beforeEach(async () => {
        bacteriaParameterPersistencePort.configure(persistBridgedDeviceParameter);
        fillAudioEngineToken();
        engineWrites.mockClear();
        notices.mockClear();
        const bus = createEventBus<{
            'ui.notify': NotifyPayload;
            'ui.confirm': ConfirmPayload;
            'ui.prompt': PromptPayload;
        }>();
        bus.on('ui.notify', notices);
        setNotificationEventBus(bus);
        observeDeviceController();
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        const project = runProjectLoadTransaction();
        expect(await project.prepare()).toBe(true);
        expect(project.activate()).toBe(true);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Bacteria Input gain');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        bacteriaStore.set({});
        trackStore.set({ tracks: [bacteriaTrack()], selectedTrackId: TRACK_ID, ghostClips: [] });
    });

    afterEach(() => {
        cleanup();
        agentProjectRepairStateStore.set(null);
        readAudioEngine().setUseCaseDeviceCollaborators(null);
        vi.restoreAllMocks();
        clearHandlerRegistry();
        clearUndoHistory();
        resetActionReplayAuthority();
        bacteriaStore.set({});
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('hydrates Lab controls and sends edits to the mounted Bacteria on an unselected track', async () => {
        const knobs = [
            { label: 'LFO 1', param: 'lfo1Rate', saved: 3.25, key: 'ArrowUp', edited: 3.26 },
            { label: 'Amt 1', param: 'lfo1Amount', saved: 0.31, key: 'ArrowDown', edited: 0.3 },
            { label: 'LFO 2', param: 'lfo2Rate', saved: 1.75, key: 'ArrowDown', edited: 1.74 },
            { label: 'Amt 2', param: 'lfo2Amount', saved: 0, key: 'ArrowUp', edited: 0.01 },
            { label: 'Env Atk', param: 'envFollowerAttack', saved: 13.5, key: 'ArrowUp', edited: 13.6 },
            { label: 'Env Rel', param: 'envFollowerRelease', saved: 350, key: 'ArrowDown', edited: 349 },
            { label: 'Steps', param: 'stepSeqSteps', saved: 9, key: 'ArrowUp', edited: 10 },
            { label: 'Step Hz', param: 'stepSeqRate', saved: 6.5, key: 'ArrowDown', edited: 6 },
        ];
        const track = bacteriaTrack({
            ...Object.fromEntries(knobs.map(({ param, saved }) => [param, saved])),
            lfo1Shape: 3,
            lfo2Shape: 2,
        });
        trackStore.set({
            tracks: [track, { ...track, id: 'selected-track', name: 'Bass', devices: [] }],
            selectedTrackId: 'selected-track',
            ghostClips: [],
        });

        render(<BacteriaPanel deviceId={DEVICE_ID} />);
        fireEvent.click(screen.getByRole('tab', { name: 'Motion', selected: false }));
        expect(screen.getByRole('tab', { name: 'Motion', selected: true })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'LFO1 Sq', pressed: true })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'LFO2 Saw', pressed: true })).toBeInTheDocument();

        for (const { label, saved } of knobs) {
            expect(screen.getByRole('slider', { name: label })).toHaveAttribute('aria-valuenow', String(saved));
        }
        expect(engineWrites).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole('button', { name: 'LFO1 S&H' }));
        fireEvent.click(screen.getByRole('button', { name: 'LFO2 Sin' }));
        for (const { label, key } of knobs) {
            const slider = screen.getByRole('slider', { name: label });
            fireEvent.keyDown(slider, { key });
            fireEvent.keyUp(slider, { key });
        }

        const editedParameters = {
            ...Object.fromEntries(knobs.map(({ param, edited }) => [param, edited])),
            lfo1Shape: 4,
            lfo2Shape: 0,
        };
        await waitFor(() => expect(rawParameterValues()).toEqual(editedParameters));
        expect(engineWrites).toHaveBeenCalledTimes(Object.keys(editedParameters).length);
        for (const [param, value] of Object.entries(editedParameters)) {
            expect(engineWrites).toHaveBeenCalledWith(TRACK_ID, DEVICE_ID, param, value);
        }
        expect(rawParameterValues(OTHER_DEVICE_ID)).toEqual({ [INPUT]: -6 });
        expect(trackStore.value?.selectedTrackId).toBe('selected-track');
        expect(screen.getByRole('button', { name: 'LFO1 S&H', pressed: true })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'LFO2 Sin', pressed: true })).toBeInTheDocument();
        for (const { label, edited } of knobs) {
            expect(screen.getByRole('slider', { name: label })).toHaveAttribute('aria-valuenow', String(edited));
        }
    });

    it('records Global Mix keyboard edits for undo and redo', async () => {
        render(<BacteriaPanel deviceId={DEVICE_ID} />);
        const knob = screen.getByRole('slider', { name: 'Mix' });
        const baseline = undoDepth();
        expect(knob).toHaveAttribute('aria-valuenow', String(DEFAULT_PATCH.mix));
        expect(rawParameterValues()).not.toHaveProperty('mix');

        fireEvent.keyDown(knob, { key: 'Home' });
        fireEvent.keyUp(knob, { key: 'Home' });
        await waitFor(() => expect(undoDepth()).toBe(baseline + 1));
        expect(rawParameterValues()).toHaveProperty('mix', 0);
        expect(knob).toHaveAttribute('aria-valuenow', '0');
        expect(projectedParameterValues()).toHaveProperty('mix', 0);
        expect(engineWrites).toHaveBeenCalledWith(TRACK_ID, DEVICE_ID, 'mix', 0);
        expect(undoDepth()).toBe(baseline + 1);

        await act(undo);
        expect(knob).toHaveAttribute('aria-valuenow', String(DEFAULT_PATCH.mix));
        expect(projectedParameterValues()).not.toHaveProperty('mix');
        expect(rawParameterValues()).not.toHaveProperty('mix');
        expect(engineWrites).toHaveBeenLastCalledWith(TRACK_ID, DEVICE_ID, 'mix', DEFAULT_PATCH.mix);

        await act(redo);
        expect(knob).toHaveAttribute('aria-valuenow', '0');
        expect(projectedParameterValues()).toHaveProperty('mix', 0);
        expect(rawParameterValues()).toHaveProperty('mix', 0);
        expect(engineWrites).toHaveBeenLastCalledWith(TRACK_ID, DEVICE_ID, 'mix', 0);
        expect(rawParameterValues()).not.toHaveProperty(INPUT);
        expect(rawParameterValues(OTHER_DEVICE_ID)).toEqual({ [INPUT]: -6 });
    });

    it('previews, cancels and commits Mix with an explicit saved value', async () => {
        trackStore.set({
            tracks: [bacteriaTrack({ mix: 0.55, [INPUT]: -2 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        render(<BacteriaPanel deviceId={DEVICE_ID} />);
        const knob = screen.getByRole('slider', { name: 'Mix' });
        Object.defineProperties(knob, {
            setPointerCapture: { configurable: true, value: vi.fn() },
            releasePointerCapture: { configurable: true, value: vi.fn() },
        });
        const baseline = undoDepth();
        expect(knob).toHaveAttribute('aria-valuenow', '0.55');
        startDrag(knob);
        const preview = Number(knob.getAttribute('aria-valuenow'));
        expect(preview).toBeGreaterThan(0.55);
        expect(engineWrites).toHaveBeenLastCalledWith(TRACK_ID, DEVICE_ID, 'mix', preview);
        expect(projectedParameterValues()).toHaveProperty('mix', 0.55);
        expect(rawParameterValues()).toHaveProperty('mix', 0.55);
        expect(undoDepth()).toBe(baseline);
        fireEvent.pointerCancel(knob, { pointerId: 1 });
        expect(knob).toHaveAttribute('aria-valuenow', '0.55');
        expect(engineWrites).toHaveBeenLastCalledWith(TRACK_ID, DEVICE_ID, 'mix', 0.55);
        expect(undoDepth()).toBe(baseline);

        startDrag(knob);
        const firstPreview = Number(knob.getAttribute('aria-valuenow'));
        fireEvent.pointerMove(knob, { pointerId: 1, clientY: 50 });
        const changed = Number(knob.getAttribute('aria-valuenow'));
        expect(changed).toBeGreaterThan(firstPreview);
        expect(engineWrites).toHaveBeenLastCalledWith(TRACK_ID, DEVICE_ID, 'mix', changed);
        expect(projectedParameterValues()).toHaveProperty('mix', 0.55);
        expect(rawParameterValues()).toHaveProperty('mix', 0.55);
        expect(undoDepth()).toBe(baseline);
        fireEvent.pointerUp(knob, { pointerId: 1 });
        await waitFor(() => expect(undoDepth()).toBe(baseline + 1));
        expect(rawParameterValues()).toHaveProperty('mix', changed);
        expect(projectedParameterValues()).toHaveProperty('mix', changed);
        await act(undo);
        expect(knob).toHaveAttribute('aria-valuenow', '0.55');
        expect(rawParameterValues()).toHaveProperty('mix', 0.55);
        expect(engineWrites).toHaveBeenLastCalledWith(TRACK_ID, DEVICE_ID, 'mix', 0.55);
        await act(redo);
        expect(knob).toHaveAttribute('aria-valuenow', String(changed));
        expect(rawParameterValues()).toHaveProperty('mix', changed);
        expect(rawParameterValues()).toHaveProperty(INPUT, -2);
        expect(rawParameterValues(OTHER_DEVICE_ID)).toEqual({ [INPUT]: -6 });
    });

    it('shows the Mix percentage beside the knob while keyboard edits change it', async () => {
        trackStore.set({
            tracks: [bacteriaTrack({ mix: 0.37 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        render(<BacteriaPanel deviceId={DEVICE_ID} />);
        const knob = screen.getByRole('slider', { name: 'Mix' });
        const control = knob.closest('[data-slot="device-knob"]');
        if (!control) {
            throw new Error('Expected the Mix knob to sit in its readout group');
        }

        expect(knob).toHaveAttribute('aria-valuemin', '0');
        expect(knob).toHaveAttribute('aria-valuemax', '1');
        expect(knob).toHaveAttribute('aria-valuenow', '0.37');
        expect(knob).toHaveAttribute('aria-valuetext', '37%');
        expect(control).toHaveTextContent('37%');

        fireEvent.keyDown(knob, { key: 'ArrowUp' });
        fireEvent.keyUp(knob, { key: 'ArrowUp' });
        await waitFor(() => expect(knob).toHaveAttribute('aria-valuenow', '0.38'));

        expect(knob).toHaveAttribute('aria-valuetext', '38%');
        expect(control).toHaveTextContent('38%');

        fireEvent.keyDown(knob, { key: 'Home' });
        fireEvent.keyUp(knob, { key: 'Home' });
        await waitFor(() => expect(knob).toHaveAttribute('aria-valuenow', '0'));

        expect(knob).toHaveAttribute('aria-valuetext', '0%');
        expect(control).toHaveTextContent('0%');

        fireEvent.keyDown(knob, { key: 'End' });
        fireEvent.keyUp(knob, { key: 'End' });
        await waitFor(() => expect(knob).toHaveAttribute('aria-valuenow', '1'));

        expect(knob).toHaveAttribute('aria-valuetext', '100%');
        expect(control).toHaveTextContent('100%');
    });

    it('previews a drag, commits it once on release, and undoes to a missing parameter', async () => {
        render(<BacteriaPanel deviceId={DEVICE_ID} />);
        const knob = inputKnob();
        const baseline = undoDepth();
        expect(knob).toHaveAttribute('aria-valuenow', String(DEFAULT_PATCH.inputGain));

        startDrag(knob);

        await waitFor(() => expect(inputWrites()).toEqual([8]));
        expect(knob).toHaveAttribute('aria-valuenow', '8');
        expect(projectedParameterValues()).not.toHaveProperty(INPUT);
        expect(rawParameterValues()).not.toHaveProperty(INPUT);
        expect(undoDepth()).toBe(baseline);

        fireEvent.pointerMove(knob, { pointerId: 1, clientY: 50 });
        fireEvent.pointerUp(knob, { pointerId: 1 });
        await waitFor(() => expect(undoDepth()).toBe(baseline + 1));
        expect(projectedParameterValues()).toHaveProperty(INPUT, 16);
        expect(rawParameterValues()).toHaveProperty(INPUT, 16);
        expect(inputWrites().at(-1)).toBe(16);

        await act(undo);
        expect(projectedParameterValues()).not.toHaveProperty(INPUT);
        expect(rawParameterValues()).not.toHaveProperty(INPUT);
        expect(undoDepth()).toBe(baseline);
        expect(knob).toHaveAttribute('aria-valuenow', String(DEFAULT_PATCH.inputGain));
        expect(inputWrites().at(-1)).toBe(DEFAULT_PATCH.inputGain);

        await act(redo);
        expect(projectedParameterValues()).toHaveProperty(INPUT, 16);
        expect(rawParameterValues()).toHaveProperty(INPUT, 16);
        expect(knob).toHaveAttribute('aria-valuenow', '16');
        expect(inputWrites().at(-1)).toBe(16);
        expect(rawParameterValues(OTHER_DEVICE_ID)).toHaveProperty(INPUT, -6);
        expect(engineWrites).not.toHaveBeenCalledWith(TRACK_ID, OTHER_DEVICE_ID, INPUT, expect.anything());
    });

    it.each([
        ['Output', 'outputGain'],
        ['Band 1 gain', 'band0_gain'],
    ])('saves a first drag of %s as its own step, undone and redone alone', async (name, parameter) => {
        render(<BacteriaPanel deviceId={DEVICE_ID} />);
        const knob = inputKnob(name);
        const baseline = undoDepth();
        fireEvent.click(screen.getByRole('button', { name: 'Bypass' }));
        await waitFor(() => expect(undoDepth()).toBe(baseline + 1));

        startDrag(knob);
        fireEvent.pointerMove(knob, { pointerId: 1, clientY: 50 });
        fireEvent.pointerUp(knob, { pointerId: 1 });

        await waitFor(() => expect(undoDepth()).toBe(baseline + 2));
        expect(rawParameterValues()).toHaveProperty(parameter, 16);

        await act(undo);

        expect(rawParameterValues()).not.toHaveProperty(parameter);
        expect(rawParameterValues()).toHaveProperty('bypass', 1);
        expect(knob).toHaveAttribute('aria-valuenow', '0');
        expect(undoDepth()).toBe(baseline + 1);

        await act(redo);

        expect(rawParameterValues()).toHaveProperty(parameter, 16);
        expect(rawParameterValues()).toHaveProperty('bypass', 1);
        expect(knob).toHaveAttribute('aria-valuenow', '16');
    });

    it.each([
        ['Solo band 1', 'band0_solo'],
        ['Mute band 1', 'band0_mute'],
    ])('saves a first press of %s as its own step, undone and redone alone', async (name, parameter) => {
        render(<BacteriaPanel deviceId={DEVICE_ID} />);
        const key = screen.getByRole('button', { name });
        const baseline = undoDepth();
        fireEvent.click(screen.getByRole('button', { name: 'Bypass' }));
        await waitFor(() => expect(undoDepth()).toBe(baseline + 1));

        fireEvent.click(key);

        await waitFor(() => expect(undoDepth()).toBe(baseline + 2));
        expect(rawParameterValues()).toHaveProperty(parameter, 1);

        await act(undo);

        expect(rawParameterValues()).not.toHaveProperty(parameter);
        expect(rawParameterValues()).toHaveProperty('bypass', 1);
        expect(key).toHaveAttribute('aria-pressed', 'false');
        expect(engineWrites).toHaveBeenLastCalledWith(TRACK_ID, DEVICE_ID, parameter, 0);
        expect(undoDepth()).toBe(baseline + 1);

        await act(redo);

        expect(rawParameterValues()).toHaveProperty(parameter, 1);
        expect(rawParameterValues()).toHaveProperty('bypass', 1);
        expect(key).toHaveAttribute('aria-pressed', 'true');
        expect(engineWrites).toHaveBeenLastCalledWith(TRACK_ID, DEVICE_ID, parameter, 1);
    });

    it.each([
        { name: 'Solo band 1', parameter: 'band0_solo' },
        { name: 'Mute band 1', parameter: 'band0_mute' },
    ])('takes a press of $name back to the value a reopened project held', async ({ name, parameter }) => {
        trackStore.set({ tracks: [bacteriaTrack({ [parameter]: 1 })], selectedTrackId: TRACK_ID, ghostClips: [] });
        render(<BacteriaPanel deviceId={DEVICE_ID} />);
        const key = screen.getByRole('button', { name });
        const baseline = undoDepth();
        expect(key).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(key);
        await waitFor(() => expect(undoDepth()).toBe(baseline + 1));
        expect(rawParameterValues()).toHaveProperty(parameter, 0);

        await act(undo);

        expect(rawParameterValues()).toHaveProperty(parameter, 1);
        expect(key).toHaveAttribute('aria-pressed', 'true');
        expect(engineWrites).toHaveBeenLastCalledWith(TRACK_ID, DEVICE_ID, parameter, 1);
    });

    it.each([
        { name: 'Band 1 gain', parameter: 'band0_gain' },
        { name: 'Output', parameter: 'outputGain' },
    ])('takes a step of $name back to the value a reopened project held', async ({ name, parameter }) => {
        trackStore.set({ tracks: [bacteriaTrack({ [parameter]: -6 })], selectedTrackId: TRACK_ID, ghostClips: [] });
        render(<BacteriaPanel deviceId={DEVICE_ID} />);
        const knob = screen.getByRole('slider', { name });
        const baseline = undoDepth();
        expect(knob).toHaveAttribute('aria-valuenow', '-6');

        fireEvent.keyDown(knob, { key: 'ArrowUp' });
        fireEvent.keyUp(knob, { key: 'ArrowUp' });
        await waitFor(() => expect(undoDepth()).toBe(baseline + 1));
        expect(rawParameterValues()).toHaveProperty(parameter, -5.5);

        await act(undo);

        expect(rawParameterValues()).toHaveProperty(parameter, -6);
        expect(knob).toHaveAttribute('aria-valuenow', '-6');
        expect(engineWrites).toHaveBeenLastCalledWith(TRACK_ID, DEVICE_ID, parameter, -6);
    });

    it('shows the device-wide gain on a band that saves none', () => {
        trackStore.set({ tracks: [bacteriaTrack({ gain: -6 })], selectedTrackId: TRACK_ID, ghostClips: [] });

        render(<BacteriaPanel deviceId={DEVICE_ID} />);

        expect(screen.getByRole('slider', { name: 'Band 1 gain' })).toHaveAttribute('aria-valuenow', '-6');
    });

    it('keeps consecutive keyboard changes and resets to an explicit zero in one step', async () => {
        await executeAppAction({
            type: 'setDeviceParameter',
            payload: { deviceId: DEVICE_ID, paramId: INPUT, value: 0 },
        });
        const baseline = undoDepth();
        render(<BacteriaPanel deviceId={DEVICE_ID} />);
        const knob = inputKnob();

        fireEvent.keyDown(knob, { key: 'ArrowUp' });
        fireEvent.keyUp(knob, { key: 'ArrowUp' });
        fireEvent.keyDown(knob, { key: 'ArrowUp' });
        fireEvent.keyUp(knob, { key: 'ArrowUp' });
        await waitFor(() => expect(undoDepth()).toBe(baseline + 2));
        expect(knob).toHaveAttribute('aria-valuenow', '1');
        expect(rawParameterValues()).toHaveProperty(INPUT, 1);

        fireEvent.doubleClick(knob);
        await waitFor(() => expect(undoDepth()).toBe(baseline + 3));
        expect(knob).toHaveAttribute('aria-valuenow', '0');
        expect(rawParameterValues()).toHaveProperty(INPUT, 0);

        await act(undo);
        expect(knob).toHaveAttribute('aria-valuenow', '1');
        await act(undo);
        expect(knob).toHaveAttribute('aria-valuenow', '0.5');
        await act(undo);
        expect(knob).toHaveAttribute('aria-valuenow', '0');
        expect(rawParameterValues()).toHaveProperty(INPUT, 0);
        expect(inputWrites().slice(-3)).toEqual([1, 0.5, 0]);
    });

    it('holds the audible preview through unrelated publication and leaves absence intact on a drag back', async () => {
        render(<BacteriaPanel deviceId={DEVICE_ID} />);
        const knob = inputKnob();
        startDrag(knob);

        await act(async () => {
            await executeAppAction({
                type: 'setDeviceParameter',
                payload: { deviceId: DEVICE_ID, paramId: 'outputGain', value: -3 },
            });
        });
        expect(knob).toHaveAttribute('aria-valuenow', '8');
        expect(inputWrites()).toEqual([8]);
        expect(rawParameterValues()).not.toHaveProperty(INPUT);
        const published = undoDepth();

        fireEvent.pointerMove(knob, { pointerId: 1, clientY: 100 });
        fireEvent.pointerUp(knob, { pointerId: 1 });
        expect(knob).toHaveAttribute('aria-valuenow', '0');
        expect(inputWrites()).toEqual([8, 0]);
        expect(rawParameterValues()).not.toHaveProperty(INPUT);
        expect(undoDepth()).toBe(published);
    });

    it('retires cancelled and unmounted gestures, including a superseded Input frame', async () => {
        const panel = render(<BacteriaPanel deviceId={DEVICE_ID} />);
        const knob = inputKnob();

        // A morph queued before the drag must not flush Input afterwards.
        act(() => {
            for (let corner = 0; corner < 4; corner++) {
                setBacteriaSnapshotValues(DEVICE_ID, corner, { [INPUT]: -6 });
            }
            applyBacteriaMorphWithAudio(DEVICE_ID, 0.5, 0.5);
            startDrag(knob);
        });
        await act(async () => {
            await new Promise<number>((resolve) => requestAnimationFrame(resolve));
        });
        expect(inputWrites()).toEqual([8]);
        fireEvent.pointerCancel(knob, { pointerId: 1 });
        expect(knob).toHaveAttribute('aria-valuenow', '0');

        startDrag(knob);
        panel.unmount();
        expect(inputWrites()).toEqual([8, 0, 8, 0]);
        expect(rawParameterValues()).not.toHaveProperty(INPUT);
        expect(undoDepth()).toBe(0);
    });

    it('rejects a held edit after another action publishes an explicit zero', async () => {
        render(<BacteriaPanel deviceId={DEVICE_ID} />);
        const knob = inputKnob();
        startDrag(knob);
        await act(async () => {
            await executeAppAction({
                type: 'setDeviceParameter',
                payload: { deviceId: DEVICE_ID, paramId: INPUT, value: 0 },
            });
        });

        fireEvent.pointerMove(knob, { pointerId: 1, clientY: 50 });
        fireEvent.pointerUp(knob, { pointerId: 1 });
        expect(knob).toHaveAttribute('aria-valuenow', '0');
        expect(inputWrites()).toEqual([8, 0]);
        expect(rawParameterValues()).toHaveProperty(INPUT, 0);
        expect(undoDepth()).toBe(1);
    });

    it('restores a preview when the action is refused', async () => {
        render(<BacteriaPanel deviceId={DEVICE_ID} />);
        const knob = inputKnob();
        startDrag(knob);
        agentProjectRepairStateStore.set({
            audioGraphValid: false,
            detectedRevision: 'repair-revision',
            inspectionAvailable: true,
            projectInvariantsValid: false,
            rawProjectRetained: true,
            repairCandidates: [],
            status: 'repair-required',
        });

        fireEvent.pointerUp(knob, { pointerId: 1 });
        await waitFor(() => expect(knob).toHaveAttribute('aria-valuenow', '0'));
        expect(inputWrites()).toEqual([8, 0]);
        expect(rawParameterValues()).not.toHaveProperty(INPUT);
        expect(undoDepth()).toBe(0);
        expect(notices).toHaveBeenCalledWith(
            expect.objectContaining({
                level: 'warning',
                message: 'Project repair is required before project actions can execute',
            })
        );
    });

    it('drops a drag as soon as a project switch revokes its edit authority', async () => {
        render(<BacteriaPanel deviceId={DEVICE_ID} />);
        const knob = inputKnob();
        startDrag(knob);
        const identity = captureProjectIdentity();

        const takeover = runProjectLoadTransaction();
        await act(async () => {
            expect(await takeover.prepare()).toBe(true);
        });
        try {
            expect(captureProjectIdentity()).toBe(identity);
            fireEvent.pointerUp(knob, { pointerId: 1 });
            expect(knob).toHaveAttribute('aria-valuenow', '0');
            expect(inputWrites()).toEqual([8, 0]);
            expect(rawParameterValues()).not.toHaveProperty(INPUT);
            expect(undoDepth()).toBe(0);
        } finally {
            takeover.abandon();
        }
    });

    it('continues a held drag after its own pending keyboard action settles', async () => {
        render(<BacteriaPanel deviceId={DEVICE_ID} />);
        const knob = inputKnob();
        await whileSnapshotHeld(() => {
            fireEvent.keyDown(knob, { key: 'ArrowUp' });
            startDrag(knob);
            expect(knob).toHaveAttribute('aria-valuenow', '8.5');
            expect(inputWrites()).toEqual([0.5]);
            expect(projectedParameterValues()).not.toHaveProperty(INPUT);
            expect(undoDepth()).toBe(0);
        });
        await waitFor(() => expect(inputWrites()).toEqual([0.5, 0.5, 8.5]));
        expect(undoDepth()).toBe(1);
        expect(rawParameterValues()).toHaveProperty(INPUT, 0.5);

        fireEvent.pointerMove(knob, { pointerId: 1, clientY: 50 });
        expect(inputWrites().at(-1)).toBe(16.5);
        expect(knob).toHaveAttribute('aria-valuenow', '16.5');
        expect(rawParameterValues()).toHaveProperty(INPUT, 0.5);
        expect(undoDepth()).toBe(1);

        fireEvent.pointerUp(knob, { pointerId: 1 });
        await waitFor(() => expect(undoDepth()).toBe(2));
        expect(rawParameterValues()).toHaveProperty(INPUT, 16.5);

        await act(undo);
        expect(rawParameterValues()).toHaveProperty(INPUT, 0.5);
        expect(knob).toHaveAttribute('aria-valuenow', '0.5');
        await act(undo);
        expect(rawParameterValues()).not.toHaveProperty(INPUT);
        expect(knob).toHaveAttribute('aria-valuenow', '0');
    });

    it('commits a keyboard edit and a released drag in order when both wait for admission', async () => {
        render(<BacteriaPanel deviceId={DEVICE_ID} />);
        const knob = inputKnob();
        await whileSnapshotHeld(() => queueKeyboardThenRelease(knob));

        await waitFor(() => expect(undoDepth()).toBe(2));
        expect(inputWrites()).toEqual([0.5, 0.5, 8.5]);
        expect(projectedParameterValues()).toHaveProperty(INPUT, 8.5);
        expect(rawParameterValues()).toHaveProperty(INPUT, 8.5);

        await act(undo);
        expect(rawParameterValues()).toHaveProperty(INPUT, 0.5);
        expect(knob).toHaveAttribute('aria-valuenow', '0.5');
        await act(undo);
        expect(rawParameterValues()).not.toHaveProperty(INPUT);
        expect(knob).toHaveAttribute('aria-valuenow', '0');

        await act(redo);
        expect(rawParameterValues()).toHaveProperty(INPUT, 0.5);
        expect(knob).toHaveAttribute('aria-valuenow', '0.5');
        await act(redo);
        expect(rawParameterValues()).toHaveProperty(INPUT, 8.5);
        expect(knob).toHaveAttribute('aria-valuenow', '8.5');
        expect(inputWrites()).toEqual([0.5, 0.5, 8.5, 0.5, 0, 0.5, 8.5]);
    });

    it('drops a queued drag when a peer supplies its expected baseline without the keyboard edit committing', async () => {
        render(<BacteriaPanel deviceId={DEVICE_ID} />);
        const knob = inputKnob();
        expect(rawParameterValues()).not.toHaveProperty(INPUT);
        await whileSnapshotHeld(
            () => queueKeyboardThenRelease(knob),
            (transaction) => publishPeerInput(transaction, 0.5)
        );

        await waitFor(() => expect(knob).toHaveAttribute('aria-valuenow', '0.5'));
        expect(projectedParameterValues()).toHaveProperty(INPUT, 0.5);
        expect(rawParameterValues()).toHaveProperty(INPUT, 0.5);
        expect(inputWrites()).toEqual([0.5]);
        expect(undoDepth()).toBe(0);
    });

    it.each(['release', 'keyboard', 'keyboard with a new held drag'] as const)(
        'leaves a newer runtime write alone while a %s is pending',
        async (kind) => {
            render(<BacteriaPanel deviceId={DEVICE_ID} />);
            const knob = inputKnob();
            await whileSnapshotHeld(() => {
                if (kind === 'release') {
                    startDrag(knob);
                    fireEvent.pointerUp(knob, { pointerId: 1 });
                } else {
                    fireEvent.keyDown(knob, { key: 'ArrowUp' });
                    fireEvent.keyUp(knob, { key: 'ArrowUp' });
                }
                if (kind === 'keyboard with a new held drag') {
                    startDrag(knob);
                }
                updateDeviceParam(TRACK_ID, DEVICE_ID, INPUT, -7);
            });

            await waitFor(() => expect(knob).toHaveAttribute('aria-valuenow', '0'));
            if (kind === 'keyboard with a new held drag') {
                fireEvent.pointerUp(knob, { pointerId: 1 });
            }
            expect(inputWrites()).toEqual(kind === 'release' ? [8, -7] : [0.5, -7]);
            expect(rawParameterValues()).not.toHaveProperty(INPUT);
            expect(undoDepth()).toBe(0);
        }
    );

    it.each([
        { name: 'Mix', param: 'mix', start: 0.5, before: '50%', after: '50.1%', next: 0.501 },
        { name: 'Input', param: 'inputGain', start: 0, before: '0.0 dB', after: '+0.05 dB', next: 0.05 },
        { name: 'Output', param: 'outputGain', start: 0, before: '0.0 dB', after: '+0.05 dB', next: 0.05 },
    ])(
        'shows fine steps visibly and in aria-valuetext for $name',
        async ({ name, param, start, before, after, next }) => {
            trackStore.set({
                tracks: [bacteriaTrack({ [param]: start })],
                selectedTrackId: TRACK_ID,
                ghostClips: [],
            });
            render(<BacteriaPanel deviceId={DEVICE_ID} />);
            const knob = screen.getByRole('slider', { name });
            const valueLine = knob.parentElement?.lastElementChild as HTMLElement;

            expect(knob).toHaveAttribute('aria-valuetext', before);
            expect(valueLine.textContent).toBe(before);

            fireEvent.keyDown(knob, { key: 'ArrowUp', shiftKey: true });
            fireEvent.keyUp(knob, { key: 'ArrowUp', shiftKey: true });

            expect(knob).toHaveAttribute('aria-valuetext', after);
            expect(valueLine.textContent).toBe(after);
            await waitFor(() => expect(rawParameterValues()).toHaveProperty(param, next));
        }
    );

    it('shows fine steps visibly and in aria-valuetext for Band 1 gain', async () => {
        trackStore.set({
            tracks: [bacteriaTrack({ band0_gain: 0 })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        render(<BacteriaPanel deviceId={DEVICE_ID} />);
        const knob = screen.getByRole('slider', { name: 'Band 1 gain' });
        const stripGroup = screen.getByRole('group', { name: 'Band 1 level' });
        const valueLine = stripGroup.lastElementChild?.lastElementChild as HTMLElement;

        expect(knob).toHaveAttribute('aria-valuetext', '0.0 dB');
        expect(valueLine.textContent).toBe('0.0 dB');
        expect(valueLine.style.minWidth).toBe('9ch');

        fireEvent.keyDown(knob, { key: 'ArrowUp', shiftKey: true });
        fireEvent.keyUp(knob, { key: 'ArrowUp', shiftKey: true });

        expect(knob).toHaveAttribute('aria-valuetext', '+0.05 dB');
        expect(valueLine.textContent).toBe('+0.05 dB');
        expect(valueLine.style.minWidth).toBe('9ch');
        await waitFor(() => expect(rawParameterValues()).toHaveProperty('band0_gain', 0.05));
    });
});
