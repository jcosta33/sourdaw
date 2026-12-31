import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { type Device, type Track, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers, persistBridgedDeviceParameter } from '#/modules/Arrangement/useCases';
import { initEngineDeviceCollaborators, readAudioEngine } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { bacteriaStore, getBacteriaState, setBacteriaActiveBand } from '../../../stores/bacteriaStore';
import { drawBacteriaDriveCurveWithAudio } from '../../../useCases/bacteriaParamBridge/drawBacteriaDriveCurveWithAudio';
import { bacteriaParameterPersistencePort } from '../../../useCases/bacteriaParameterPersistencePort';
import { getBacteriaHandlers } from '../../../useCases/getBacteriaHandlers';
import { BacteriaPanel } from '../BacteriaPanel';

const TRACK = 'guitar';
const DEVICE = 'bacteria-guitar';
const OTHER_DEVICE = 'bacteria-other';

// The screen is 110 by 110 and its plot 5px inside it. An undrawn band's first handle stands at (65.5, 105).
const PRESS = { clientX: 65.5, clientY: 105, pointerId: 1 };
const DRAGGED = {
    band0_driveCurveDrawn: 1,
    band0_driveCurveX1: 0,
    band0_driveCurveY1: 0.5,
    band0_driveCurveX2: -0.21,
    band0_driveCurveY2: 1,
};
const RESET = {
    band0_driveCurveDrawn: 0,
    band0_driveCurveX1: 0.21,
    band0_driveCurveY1: -1,
    band0_driveCurveX2: -0.21,
    band0_driveCurveY2: 1,
};

/** A curve on a band no case drags, written to show that everything asked for before it has landed. */
const SENTINEL = { x1: 0, y1: 0, x2: 0, y2: 0 };
const SAVED_SENTINEL = {
    band2_driveCurveDrawn: 1,
    band2_driveCurveX1: 0,
    band2_driveCurveY1: 0,
    band2_driveCurveX2: 0,
    band2_driveCurveY2: 0,
};

function device(id: string, parameterValues: Device['parameterValues']): Device {
    return { id, type: 'bacteria', name: 'Bacteria', bypassed: false, parameterValues };
}

function seedDevices(parameterValues: Device['parameterValues']): void {
    const owner = createTrack({ id: TRACK, name: 'Guitar', kind: 'audio' });
    trackStore.set({
        tracks: [{ ...owner, devices: [device(DEVICE, parameterValues), device(OTHER_DEVICE, { bandCount: 1 })] }],
        selectedTrackId: TRACK,
        ghostClips: [],
    });
    flushAutomergeStorageWrites();
}

function savedValues(id = DEVICE): Device['parameterValues'] {
    flushAutomergeStorageWrites();
    const root = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root');
    const saved = root?.tracks.tracks[0]?.devices.find((candidate) => candidate.id === id);
    if (!saved) {
        throw new Error('Expected the Bacteria device in the project');
    }
    return structuredClone(saved.parameterValues);
}

/** Undo takes back a group's actions together, and every drawing is one group. */
function undoSteps(): number {
    const past = undoHistoryStore.value?.past ?? [];
    return new Set(past.map((entry) => entry.groupId)).size;
}

function watchAudioEngine(): void {
    const wire = vi.spyOn(readAudioEngine(), 'setUseCaseDeviceCollaborators');
    initEngineDeviceCollaborators();
    const collaborators = wire.mock.calls[0]?.[0];
    if (!collaborators) {
        throw new Error('Expected the AudioEngine parameter receipt wiring');
    }
    vi.spyOn(readAudioEngine(), 'updateDeviceParam').mockImplementation((trackId, deviceId, key) => {
        const complete = collaborators.captureParameterWriteReceipt(trackId, deviceId, key).begin();
        complete();
    });
    vi.spyOn(readAudioEngine(), 'updateDevicePatch').mockImplementation(() => undefined);
}

function openSection(name: 'Signal' | 'Shapes'): void {
    fireEvent.click(screen.getByRole('tab', { name }));
}

function selectBand(name: 'Band 1' | 'Band 2'): void {
    openSection('Signal');
    fireEvent.click(screen.getByRole('button', { name }));
    openSection('Shapes');
}

function driveCurve(): HTMLElement {
    return screen.getByRole('group', { name: 'Drive curve' });
}

/** The Drive curve's screen, given a size. */
function curveScreen(): HTMLElement {
    const element = driveCurve().querySelector<HTMLElement>('[data-slot="shape-screen"]');
    if (!element) {
        throw new TypeError('expected the drawing to stand on a screen');
    }
    element.getBoundingClientRect = () => new DOMRect(0, 0, 110, 110);
    return element;
}

function shownPath(): string | null | undefined {
    return driveCurve().querySelector('[data-slot="shape-curve"]')?.getAttribute('d');
}

/** Drag the undrawn first handle to the middle of the width, a quarter of the way down. */
function drawCurve(): void {
    const surface = curveScreen();
    fireEvent.pointerDown(surface, PRESS);
    fireEvent.pointerMove(surface, { clientX: 55, clientY: 30, pointerId: 1 });
    fireEvent.pointerUp(surface, { pointerId: 1 });
}

describe('Bacteria Drive curve in the project', () => {
    beforeEach(async () => {
        fillCommandRegisteredPorts();
        bacteriaParameterPersistencePort.configure(persistBridgedDeviceParameter);
        fillAudioEngineToken();
        setNotificationEventBus(
            createEventBus<{ 'ui.notify': NotifyPayload; 'ui.confirm': ConfirmPayload; 'ui.prompt': PromptPayload }>()
        );
        watchAudioEngine();
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        const project = runProjectLoadTransaction();
        expect(await project.prepare()).toBe(true);
        expect(project.activate()).toBe(true);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Bacteria drive curve');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getBacteriaHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });
        bacteriaStore.set({});
    });

    afterEach(() => {
        cleanup();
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

    it('opens a song saved without a curve as undrawn, and leaves its saved values alone', () => {
        const saved = { bandCount: 1, band0_distortionMode: 8 };
        seedDevices(saved);

        render(<BacteriaPanel deviceId={DEVICE} />);
        openSection('Shapes');

        const first = within(driveCurve()).getByRole('slider', { name: 'First handle' });
        expect(first).toHaveAttribute('aria-valuetext', 'Input 21%, output -100%');
        expect(getBacteriaState(DEVICE).patch.bands[0]).toMatchObject({
            distortionMode: 'custom',
            driveCurveDrawn: false,
        });
        expect(savedValues()).toEqual(saved);
        expect(undoSteps()).toBe(0);
    });

    it('saves a drawn curve, keeps it across tabs, and follows undo and redo', async () => {
        seedDevices({ bandCount: 1 });
        render(<BacteriaPanel deviceId={DEVICE} />);
        openSection('Shapes');
        const undrawn = shownPath();

        drawCurve();

        await waitFor(() => expect(undoSteps()).toBe(1));
        expect(savedValues()).toMatchObject(DRAGGED);
        const drawn = shownPath();
        expect(drawn).not.toBe(undrawn);
        expect(within(driveCurve()).queryByText('Band 1')).not.toBeInTheDocument();

        openSection('Signal');
        openSection('Shapes');
        expect(shownPath()).toBe(drawn);

        await act(undo);
        await waitFor(() => expect(shownPath()).toBe(undrawn));
        expect(savedValues()).toEqual({ bandCount: 1 });

        await act(redo);
        await waitFor(() => expect(shownPath()).toBe(drawn));
        expect(savedValues()).toMatchObject(DRAGGED);
    });

    it('resets a drawn curve to undrawn in one step, which the engine is told and undo takes back', async () => {
        seedDevices({ bandCount: 1 });
        render(<BacteriaPanel deviceId={DEVICE} />);
        openSection('Shapes');
        const undrawn = shownPath();
        const engine = vi.mocked(readAudioEngine().updateDeviceParam);
        engine.mockClear();
        /** Every drive-curve value this device's engine has been sent since then, oldest first. */
        const sent = () =>
            engine.mock.calls
                .filter(([, deviceId, key]) => deviceId === DEVICE && key.includes('driveCurve'))
                .map(([, , key, value]) => [key, value] as const);
        drawCurve();
        await waitFor(() => expect(undoSteps()).toBe(1));
        const drawn = shownPath();
        const sentByDrawing = sent().length;

        fireEvent.keyDown(within(driveCurve()).getByRole('slider', { name: 'First handle' }), { key: 'Delete' });

        await waitFor(() => expect(undoSteps()).toBe(2));
        expect(savedValues()).toEqual({ bandCount: 1, ...RESET });
        expect(shownPath()).toBe(undrawn);
        expect(sent().slice(sentByDrawing)).toContainEqual(['band0_driveCurveDrawn', 0]);
        // A reset sends only what differs, so this is the last value the engine heard for each.
        expect(Object.fromEntries(sent())).toEqual(RESET);

        await act(undo);
        await waitFor(() => expect(shownPath()).toBe(drawn));
        expect(savedValues()).toMatchObject(DRAGGED);
    });

    it('saves one held key as one undo step', async () => {
        seedDevices({ bandCount: 1 });
        render(<BacteriaPanel deviceId={DEVICE} />);
        openSection('Shapes');
        const undrawn = shownPath();
        const first = within(driveCurve()).getByRole('slider', { name: 'First handle' });

        fireEvent.keyDown(first, { key: 'ArrowUp', shiftKey: true });
        fireEvent.keyDown(first, { key: 'ArrowUp', shiftKey: true, repeat: true });
        fireEvent.keyUp(first, { key: 'ArrowUp' });

        await waitFor(() => expect(undoSteps()).toBe(1));
        expect(savedValues()).toMatchObject({ band0_driveCurveDrawn: 1, band0_driveCurveY1: -0.8 });

        await act(undo);
        await waitFor(() => expect(shownPath()).toBe(undrawn));
        expect(savedValues()).toEqual({ bandCount: 1 });
    });

    it('labels a step that changes one number, and undoes and redoes it', async () => {
        const drawnBefore = { bandCount: 1, ...RESET, band0_driveCurveDrawn: 1 };
        seedDevices(drawnBefore);
        render(<BacteriaPanel deviceId={DEVICE} />);
        openSection('Shapes');
        const before = shownPath();
        const first = within(driveCurve()).getByRole('slider', { name: 'First handle' });

        fireEvent.keyDown(first, { key: 'ArrowUp', shiftKey: true });
        fireEvent.keyUp(first, { key: 'ArrowUp' });

        await waitFor(() => expect(undoSteps()).toBe(1));
        expect(undoHistoryStore.value?.past).toEqual([
            expect.objectContaining({ groupId: expect.any(String), groupLabel: 'Draw drive curve' }),
        ]);
        expect(savedValues()).toEqual({ ...drawnBefore, band0_driveCurveY1: -0.9 });
        const after = shownPath();

        await act(undo);
        await waitFor(() => expect(shownPath()).toBe(before));
        expect(savedValues()).toEqual(drawnBefore);

        await act(redo);
        await waitFor(() => expect(shownPath()).toBe(after));
        expect(savedValues()).toEqual({ ...drawnBefore, band0_driveCurveY1: -0.9 });
    });

    it('draws the curve on the Signal tab once drawn, and soft clip again after a reset', async () => {
        seedDevices({ bandCount: 1, band0_distortionMode: 8 });
        render(<BacteriaPanel deviceId={DEVICE} />);
        /** The line beside the Drive controls, which stand on the Signal tab. */
        const driveLine = () => {
            openSection('Signal');
            const module = screen.getByRole('group', { name: 'Band 1 Drive' });
            const line = module.querySelector('[data-module-screen] path[data-role="line"]')?.getAttribute('d');
            openSection('Shapes');
            return line;
        };
        const softClip = driveLine();

        drawCurve();
        await waitFor(() => expect(undoSteps()).toBe(1));
        expect(driveLine()).toEqual(expect.any(String));
        expect(driveLine()).not.toBe(softClip);

        fireEvent.keyDown(within(driveCurve()).getByRole('slider', { name: 'First handle' }), { key: 'Delete' });
        await waitFor(() => expect(undoSteps()).toBe(2));
        expect(driveLine()).toBe(softClip);
    });

    it('shows and draws each band its own curve', async () => {
        seedDevices({ bandCount: 2 });
        render(<BacteriaPanel deviceId={DEVICE} />);
        openSection('Shapes');
        const undrawn = shownPath();
        expect(driveCurve()).toHaveTextContent('Band 1');
        drawCurve();
        await waitFor(() => expect(undoSteps()).toBe(1));
        const first = shownPath();

        selectBand('Band 2');

        expect(driveCurve()).toHaveTextContent('Band 2');
        expect(shownPath()).toBe(undrawn);
        drawCurve();
        await waitFor(() => expect(undoSteps()).toBe(2));
        expect(savedValues()).toMatchObject({ ...DRAGGED, band1_driveCurveDrawn: 1, band1_driveCurveY1: 0.5 });

        selectBand('Band 1');
        expect(shownPath()).toBe(first);
    });

    it.each(['band', 'device'])('writes no curve when the %s changes in the middle of a drag', async (changed) => {
        seedDevices({ bandCount: 2 });
        const { rerender } = render(<BacteriaPanel deviceId={DEVICE} />);
        openSection('Shapes');
        const undrawn = shownPath();
        fireEvent.pointerDown(curveScreen(), PRESS);
        fireEvent.pointerMove(curveScreen(), { clientX: 55, clientY: 30, pointerId: 1 });
        expect(shownPath()).not.toBe(undrawn);

        if (changed === 'band') {
            act(() => setBacteriaActiveBand(DEVICE, 1));
        } else {
            rerender(<BacteriaPanel deviceId={OTHER_DEVICE} />);
        }
        fireEvent.pointerMove(curveScreen(), { clientX: 60, clientY: 40, pointerId: 1 });
        fireEvent.pointerUp(curveScreen(), { pointerId: 1 });

        expect(shownPath()).toBe(undrawn);
        expect(getBacteriaState(DEVICE).patch.bands[0]).toMatchObject({ driveCurveDrawn: false, driveCurveY1: -1 });

        // A device's drawings are written in turn, so one made now on each lands after any the release made.
        act(() => {
            drawBacteriaDriveCurveWithAudio(DEVICE, 2, SENTINEL);
            drawBacteriaDriveCurveWithAudio(OTHER_DEVICE, 2, SENTINEL);
        });
        await waitFor(() => expect(undoSteps()).toBeGreaterThanOrEqual(2));
        await waitFor(() => expect(savedValues(OTHER_DEVICE)).toHaveProperty('band2_driveCurveDrawn', 1));

        expect(savedValues()).toEqual({ bandCount: 2, ...SAVED_SENTINEL });
        expect(savedValues(OTHER_DEVICE)).toEqual({ bandCount: 1, ...SAVED_SENTINEL });
        expect(undoSteps()).toBe(2);
    });
});
