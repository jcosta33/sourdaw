import { type ReactElement } from 'react';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { TooltipProvider } from '#/components/ui/tooltip';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { type Track, trackStore } from '#/modules/Arrangement/stores';
import {
    createTrack,
    getArrangementHandlers,
    persistBridgedDeviceParameter,
    setDeviceParameter,
} from '#/modules/Arrangement/useCases';
import { initEngineDeviceCollaborators, readAudioEngine } from '#/modules/AudioEngine/useCases';
import * as automationUseCases from '#/modules/Automation/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import { defaultTransportState, setGestureClockSource, transportStore } from '#/modules/Transport/stores';
import { orderDeviceParametersForReplay } from '#/utils/devicePatchPrecedence';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import {
    fromBacteriaModAssignmentsState,
    toBacteriaModAssignmentsState,
} from '../../../models/BacteriaModAssignmentsState';
import { type BacteriaModAssignment } from '../../../models/BacteriaPatch';
import { bacteriaStore, getBacteriaState } from '../../../stores/bacteriaStore';
import { bacteriaParameterPersistencePort } from '../../../useCases/bacteriaParameterPersistencePort';
import { getBacteriaHandlers } from '../../../useCases/getBacteriaHandlers';
import { frequencyY } from '../../helpers/signalPathCrossover';
import { BacteriaPanel } from '../BacteriaPanel';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

/** The width the panel is given; without one, each part takes its widest. */
const layout = vi.hoisted((): { width: number | null } => ({ width: null }));

vi.mock('../../components/FitRendererWidth', () => ({
    FitRendererWidth: ({ maxWidth, children }: { maxWidth: number; children: (width: number) => ReactElement }) =>
        children(layout.width ?? maxWidth),
}));

const DEVICE_ID = 'bacteria-crossover';
const TRACK_ID = 'crossover-track';
const KEYS = ['crossoverFreq1', 'crossoverFreq2', 'crossoverFreq3', 'crossoverFreq4', 'crossoverFreq5'] as const;

/** The engine's corners, moved by its own rule: a written corner keeps its value and the others yield. */
function createEngine(start: readonly number[] = [200, 800, 2500, 6000, 12000]) {
    const corners = [...start];
    function write(paramId: string, value: number): void {
        const index = KEYS.findIndex((key) => key === paramId);
        if (index < 0) {
            return;
        }
        corners[index] = value;
        for (let lower = index - 1; lower >= 0; lower--) {
            corners[lower] = Math.min(corners[lower]!, corners[lower + 1]!);
        }
        for (let higher = index + 1; higher < corners.length; higher++) {
            corners[higher] = Math.max(corners[higher]!, corners[higher - 1]!);
        }
    }
    return { corners, write };
}

/** The Web Audio carrier: its node takes scalars one at a time and none from a patch. */
let engine = createEngine();
const patches: Record<string, unknown>[] = [];

/** What the native carrier plays after the recorded patches, each applied in the order of its names. */
function nativeAfterPatches(start: readonly number[]): number[] {
    const native = createEngine(start);
    for (const patch of patches) {
        for (const [paramId, value] of Object.entries(patch).toSorted(([a], [b]) => a.localeCompare(b))) {
            if (typeof value === 'number') {
                native.write(paramId, value);
            }
        }
    }
    return native.corners;
}

/** Where each carrier ends after one undo or redo of a write that reaches it as a patch. */
async function replayOnBothCarriers(step: () => Promise<unknown>) {
    const start = [...engine.corners];
    patches.length = 0;
    await act(async () => {
        await step();
    });
    return { web: [...engine.corners], native: nativeAfterPatches(start) };
}

function onBoth(corners: number[]) {
    return { web: corners, native: corners };
}

/** What a freshly built device plays from what the project saves. */
function playedAfterReopen(saved: Record<string, number>): number[] {
    const reopened = createEngine();
    for (const [paramId, value] of orderDeviceParametersForReplay('bacteria', saved)) {
        reopened.write(paramId, value);
    }
    return reopened.corners;
}

function observeEngine(): void {
    const wire = vi.spyOn(readAudioEngine(), 'setUseCaseDeviceCollaborators');
    initEngineDeviceCollaborators();
    const collaborators = wire.mock.calls[0]?.[0];
    if (!collaborators) {
        throw new Error('Expected the AudioEngine parameter receipt wiring');
    }
    vi.spyOn(readAudioEngine(), 'updateDeviceParam').mockImplementation((trackId, deviceId, paramId, value) => {
        const complete = collaborators.captureParameterWriteReceipt(trackId, deviceId, paramId).begin();
        engine.write(paramId, value);
        complete();
    });
    vi.spyOn(readAudioEngine(), 'updateDevicePatch').mockImplementation((_trackId, _deviceId, patch) => {
        patches.push(patch);
    });
}

/** A transport of its own, so that no case changes the shared default. */
function stoppedTransport() {
    return { ...defaultTransportState, isPlaying: false };
}

/** A device in Parallel routing, which is where the crossover handles show. */
function device(bandCount: number, ...corners: number[]): Record<string, number> {
    return { globalRouting: 1, bandCount, ...Object.fromEntries(corners.map((value, index) => [KEYS[index]!, value])) };
}

/** Open a project that saves these values; the engine builds the device from them. */
function open(parameterValues: Record<string, number>): void {
    const track: Track = createTrack({ id: TRACK_ID, name: 'Guitar', kind: 'audio' });
    const devices = [{ id: DEVICE_ID, name: 'Bacteria', type: 'bacteria', bypassed: false, parameterValues }];
    trackStore.set({ tracks: [{ ...track, devices }], selectedTrackId: TRACK_ID, ghostClips: [] });
    engine = createEngine();
    for (const [paramId, value] of orderDeviceParametersForReplay('bacteria', parameterValues)) {
        engine.write(paramId, value);
    }
    render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });
}

function savedDevice() {
    flushAutomergeStorageWrites();
    const root = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root');
    const saved = root?.tracks.tracks[0]?.devices[0];
    if (!saved) {
        throw new Error('Expected the Bacteria device in the project');
    }
    return saved;
}

function savedValues(): Record<string, number> {
    return Object.fromEntries(Object.entries(savedDevice().parameterValues));
}

function shownCorners(): number[] {
    const { patch } = getBacteriaState(DEVICE_ID);
    return KEYS.map((key) => patch[key]);
}

/** The steps undo takes one at a time: a run of entries under one group is a single step. */
function undoDepth(): number {
    const past = undoHistoryStore.value?.past ?? [];
    return past.filter((entry, index) => !entry.groupId || entry.groupId !== past[index - 1]?.groupId).length;
}

/** A key of the whole device: each band's routing row offers some of the same words as the global one. */
function deviceKey(group: string, name: string): HTMLElement {
    return within(screen.getByRole('group', { name: group })).getByRole('button', { name });
}

/**
 * Press the on-screen crossover at `handle`, `offset` pixels below its line, and return the moves and
 * endings of that one drag.
 */
function grab(handle: number, from: number, offset = 0) {
    const slider = screen.getByRole('slider', { name: `Crossover ${handle + 1}` });
    slider.setPointerCapture = vi.fn();
    const pressY = frequencyY(from) + offset;
    fireEvent.pointerDown(slider, { button: 0, clientX: 10, clientY: pressY, pointerId: 1 });
    return {
        slider,
        to(frequency: number): void {
            fireEvent.pointerMove(slider, { clientX: 10, clientY: frequencyY(frequency) + offset, pointerId: 1 });
        },
        /** Move sideways without moving up or down. */
        jitter(clientX: number): void {
            fireEvent.pointerMove(slider, { clientX, clientY: pressY, pointerId: 1 });
        },
        release(): void {
            fireEvent.pointerUp(slider, { pointerId: 1 });
        },
    };
}

/** Open the Motion tab and press the first crossover on its map, on an 800 px wide box. */
function grabOnMotionMap() {
    fireEvent.click(screen.getByRole('tab', { name: 'Motion' }));
    const handle = document.querySelector<HTMLElement>('.cursor-ew-resize');
    const map = handle?.parentElement;
    if (!handle || !map) {
        throw new Error('Expected the crossover map');
    }
    handle.setPointerCapture = vi.fn();
    map.getBoundingClientRect = () => new DOMRect(0, 0, 800, 80);
    fireEvent.pointerDown(handle, { button: 0, clientX: 100, pointerId: 1 });
    return {
        to(clientX: number): void {
            fireEvent.pointerMove(handle, { clientX, pointerId: 1 });
        },
        release(): void {
            fireEvent.pointerUp(handle, { pointerId: 1 });
        },
    };
}

function drag(handle: number, from: number, to: number): void {
    const held = grab(handle, from);
    held.to(to);
    held.release();
}

/** Waits for the release to land as the one undo step it makes. */
async function savedAs(expected: Record<string, number>): Promise<void> {
    await waitFor(() => {
        expect(savedValues()).toEqual(expected);
        expect(undoDepth()).toBe(1);
    });
}

/** Lets a release that has nothing to save run to its end. */
async function settle(): Promise<void> {
    await act(() => Promise.resolve());
}

const notices = vi.fn<(notice: NotifyPayload) => void>();
const noticeBus = createEventBus<{
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
}>();
noticeBus.on('ui.notify', notices);

describe('Bacteria crossover controls', () => {
    beforeEach(async () => {
        bacteriaParameterPersistencePort.configure(persistBridgedDeviceParameter);
        fillAudioEngineToken();
        notices.mockReset();
        setNotificationEventBus(noticeBus);
        observeEngine();
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        const project = runProjectLoadTransaction();
        expect(await project.prepare()).toBe(true);
        expect(project.activate()).toBe(true);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Bacteria crossover drag');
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
        patches.length = 0;
        layout.width = null;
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
        transportStore.set(stoppedTransport());
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('stops at the neighbour, saves one step, survives a reopen, and undoes and redoes whole', async () => {
        const before = device(3, 200, 800, 2500, 6000, 12000);
        const after = device(3, 800, 800, 2500, 6000, 12000);
        open(before);

        drag(0, 200, 5000);
        await savedAs(after);

        expect(shownCorners()).toEqual([800, 800, 2500, 6000, 12000]);
        expect(engine.corners).toEqual([800, 800, 2500, 6000, 12000]);
        expect(playedAfterReopen(savedValues())).toEqual(engine.corners);

        await act(() => undo());

        expect(savedValues()).toEqual(before);
        expect(engine.corners).toEqual([200, 800, 2500, 6000, 12000]);
        expect(shownCorners()).toEqual([200, 800, 2500, 6000, 12000]);
        expect(trackStore.value?.tracks[0]?.devices).toHaveLength(1);

        await act(() => redo());

        expect(savedValues()).toEqual(after);
        expect(engine.corners).toEqual([800, 800, 2500, 6000, 12000]);
    });

    it.each(['write', 'touch', 'latch'] as const)(
        'records no automation for a drag, its release or its undo while the track plays in %s mode',
        async (automationMode) => {
            const before = device(3, 200, 800, 2500, 6000, 12000);
            const after = device(3, 500, 800, 2500, 6000, 12000);
            open(before);
            const tracks = (trackStore.value?.tracks ?? []).map((track) => ({ ...track, automationMode }));
            trackStore.set({ tracks, selectedTrackId: TRACK_ID, ghostClips: [] });
            flushAutomergeStorageWrites();
            setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => 1 });
            transportStore.set({ ...defaultTransportState, isPlaying: true });
            const recording = vi.spyOn(automationUseCases, 'recordAutomationValue').mockImplementation(() => undefined);

            drag(0, 200, 500);
            await savedAs(after);
            await act(() => undo());

            expect(savedValues()).toEqual(before);
            expect(engine.corners).toEqual([200, 800, 2500, 6000, 12000]);
            expect(recording).not.toHaveBeenCalled();

            // The same write without the suppression is recorded, so the pass was open all along.
            act(() => {
                setDeviceParameter(DEVICE_ID, 'crossoverFreq1', 300, { transient: true });
            });
            expect(recording).toHaveBeenCalledTimes(1);
        }
    );

    it('follows a drag past the neighbour and back without saving anything', async () => {
        const before = device(3, 200, 800, 2500, 6000, 12000);
        open(before);
        const held = grab(0, 200);

        held.to(5000);
        expect(engine.corners).toEqual([800, 800, 2500, 6000, 12000]);
        expect(savedValues()).toEqual(before);

        held.to(200);
        expect(engine.corners).toEqual([200, 800, 2500, 6000, 12000]);

        held.release();
        await settle();
        expect(savedValues()).toEqual(before);
        expect(undoDepth()).toBe(0);
        expect(engine.corners).toEqual([200, 800, 2500, 6000, 12000]);
    });

    it('saves the corners beyond the band count that the move carries, in the same step', async () => {
        const before = device(2, 200, 800, 2500, 6000, 12000);
        const after = device(2, 3000, 3000, 3000, 6000, 12000);
        open(before);

        drag(0, 200, 3000);
        await savedAs(after);

        expect(shownCorners()[0]).toBe(3000);
        expect(engine.corners).toEqual([3000, 3000, 3000, 6000, 12000]);
        expect(playedAfterReopen({ ...savedValues(), bandCount: 3 })).toEqual(engine.corners);

        await act(() => undo());

        expect(savedValues()).toEqual(before);
        expect(engine.corners).toEqual([200, 800, 2500, 6000, 12000]);
    });

    it('saves a corner moved by keyboard to its limit, with the corners it carries, in one step', async () => {
        const before = device(3, 200, 800, 2500, 6000, 12000);
        const after = device(3, 200, 20_000, 20_000, 20_000, 20_000);
        open(before);

        fireEvent.keyDown(screen.getByRole('slider', { name: 'Crossover 2' }), { key: 'End' });
        await savedAs(after);

        expect(shownCorners()[1]).toBe(20_000);
        expect(engine.corners).toEqual([200, 20_000, 20_000, 20_000, 20_000]);

        await act(() => undo());

        expect(savedValues()).toEqual(before);
        expect(engine.corners).toEqual([200, 800, 2500, 6000, 12000]);
    });

    it.each([
        {
            name: 'crossovers saved out of order',
            saved: device(3, 5000, 800, 2500, 6000, 12000),
            played: [800, 800, 2500, 6000, 12000],
            moved: device(3, 200, 800, 2500, 6000, 12000),
        },
        {
            name: 'a corner beyond the band count saved below the one on screen',
            saved: device(2, 3000, 800, 2500, 6000, 12000),
            played: [3000, 3000, 3000, 6000, 12000],
            moved: device(2, 200, 3000, 3000, 6000, 12000),
        },
        {
            name: 'a corner beyond the band count saved above the next one',
            saved: device(2, 1000, 5000, 800, 6000, 12000),
            played: [1000, 1000, 1000, 6000, 12000],
            moved: device(2, 200, 1000, 1000, 6000, 12000),
        },
        {
            name: 'one corner saved above the defaults of the others',
            saved: device(3, 3000),
            played: [3000, 3000, 3000, 6000, 12000],
            moved: device(3, 200, 3000, 3000, 6000, 12000),
        },
    ])('shows what plays for $name, rewriting them only with the first move', async ({ saved, played, moved }) => {
        open(saved);

        expect(shownCorners()).toEqual(played);
        expect(savedValues()).toEqual(saved);
        expect(undoDepth()).toBe(0);

        drag(0, played[0]!, 200);
        await savedAs(moved);
        expect(engine.corners).toEqual(playedAfterReopen(moved));

        const undone = await replayOnBothCarriers(() => undo());

        expect(savedValues()).toEqual(saved);
        expect(undone).toEqual(onBoth(played));
        expect(shownCorners()).toEqual(played);

        const redone = await replayOnBothCarriers(() => redo());

        expect(savedValues()).toEqual(moved);
        expect(redone).toEqual(onBoth(playedAfterReopen(moved)));
    });

    it('restores corners the device never saved, so that a later fourth band plays as after a reopen', async () => {
        const before = device(3, 200, 3000);
        open(before);
        drag(0, 200, 100);
        await savedAs(device(3, 100, 3000, 3000, 6000, 12000));

        const undone = await replayOnBothCarriers(() => undo());

        expect(savedValues()).toEqual(before);
        expect(undone).toEqual(onBoth(playedAfterReopen(before)));

        fireEvent.click(deviceKey('Bands', '4'));
        await waitFor(() => expect(savedValues()).toEqual(device(4, 200, 3000)));

        expect(engine.corners).toEqual(playedAfterReopen(savedValues()));
    });

    it('undoes and redoes a move around a route added after it, and keeps the route', async () => {
        const saved = device(3, 5000, 800, 2500, 6000, 12000);
        const moved = device(3, 200, 800, 2500, 6000, 12000);
        const routes: BacteriaModAssignment[] = [
            { sourceId: 'macro1', targetParam: 'band0_gain', amount: 0.4, bipolar: false },
        ];
        open(saved);
        drag(0, 800, 200);
        await savedAs(moved);
        act(() => {
            const tracks = (trackStore.value?.tracks ?? []).map((track) => ({
                ...track,
                devices: track.devices.map((candidate) => ({
                    ...candidate,
                    deviceState: toBacteriaModAssignmentsState(routes),
                })),
            }));
            trackStore.set({ tracks, selectedTrackId: TRACK_ID, ghostClips: [] });
        });
        flushAutomergeStorageWrites();

        await replayOnBothCarriers(() => undo());

        expect(savedValues()).toEqual(saved);
        expect(engine.corners).toEqual(playedAfterReopen(saved));
        expect(patches.filter((patch) => Object.hasOwn(patch, 'modAssignments'))).toEqual([]);
        expect(fromBacteriaModAssignmentsState(savedDevice().deviceState)).toEqual(routes);
        expect(getBacteriaState(DEVICE_ID).patch.modAssignments).toEqual(routes);

        await replayOnBothCarriers(() => redo());

        expect(savedValues()).toEqual(moved);
        expect(engine.corners).toEqual(playedAfterReopen(moved));
        expect(patches.filter((patch) => Object.hasOwn(patch, 'modAssignments'))).toEqual([]);
        expect(fromBacteriaModAssignmentsState(savedDevice().deviceState)).toEqual(routes);
        expect(getBacteriaState(DEVICE_ID).patch.modAssignments).toEqual(routes);
    });

    it('keeps a corner under a pointer that pressed beside it, and saves nothing back at the press', async () => {
        const before = device(3, 200, 800, 2500, 6000, 12000);
        open(before);
        const held = grab(0, 200, 3);

        held.to(500);
        expect(engine.corners).toEqual([500, 800, 2500, 6000, 12000]);

        held.to(200);
        expect(engine.corners).toEqual([200, 800, 2500, 6000, 12000]);

        held.release();
        await settle();
        expect(savedValues()).toEqual(before);
        expect(undoDepth()).toBe(0);
    });

    it('moves nothing for a press beside a corner that only shifts sideways', async () => {
        const before = device(3, 200, 800, 2500, 6000, 12000);
        open(before);
        const held = grab(0, 200, 3);

        held.jitter(30);
        expect(engine.corners).toEqual([200, 800, 2500, 6000, 12000]);
        expect(shownCorners()).toEqual([200, 800, 2500, 6000, 12000]);

        held.release();
        await settle();
        expect(savedValues()).toEqual(before);
        expect(undoDepth()).toBe(0);
    });

    it.each([
        {
            ending: 'the pointer is cancelled',
            end: (slider: HTMLElement) => fireEvent.pointerCancel(slider, { pointerId: 1 }),
        },
        {
            ending: 'the capture is lost',
            end: (slider: HTMLElement) => fireEvent.lostPointerCapture(slider, { pointerId: 1 }),
        },
    ])('goes back to the saved corners when $ending', async ({ end }) => {
        const before = device(3, 200, 800, 2500, 6000, 12000);
        open(before);
        const held = grab(0, 200);
        held.to(500);
        expect(engine.corners).toEqual([500, 800, 2500, 6000, 12000]);

        end(held.slider);

        expect(engine.corners).toEqual([200, 800, 2500, 6000, 12000]);
        expect(shownCorners()).toEqual([200, 800, 2500, 6000, 12000]);
        held.release();
        await settle();
        expect(savedValues()).toEqual(before);
        expect(undoDepth()).toBe(0);
    });

    it('saves two drags when the second is released before the first has saved', async () => {
        const before = device(3, 200, 800, 2500, 6000, 12000);
        open(before);

        drag(0, 200, 300);
        drag(0, 300, 200);

        await waitFor(() => {
            expect(undoDepth()).toBe(2);
            expect(savedValues()).toEqual(before);
        });
        await waitFor(() => expect(engine.corners).toEqual([200, 800, 2500, 6000, 12000]));

        await act(() => undo());

        expect(savedValues()).toEqual(device(3, 300, 800, 2500, 6000, 12000));
        expect(engine.corners).toEqual([300, 800, 2500, 6000, 12000]);
    });

    it('goes back to the saved corners when Escape gives a drag up', () => {
        const before = device(2, 200, 800, 2500, 6000, 12000);
        open(before);
        const held = grab(0, 200);
        held.to(7000);

        fireEvent.keyDown(window, { key: 'Escape' });
        held.to(9000);
        held.release();

        expect(engine.corners).toEqual([200, 800, 2500, 6000, 12000]);
        expect(shownCorners()).toEqual([200, 800, 2500, 6000, 12000]);
        expect(savedValues()).toEqual(before);
        expect(undoDepth()).toBe(0);
    });

    it('saves one step for a drag on the Motion tab’s crossover map', async () => {
        open(device(3, 200, 800, 2500, 6000, 12000));
        const held = grabOnMotionMap();

        held.to(120);
        held.to(900);
        held.release();
        await savedAs(device(3, 800, 800, 2500, 6000, 12000));

        expect(engine.corners).toEqual([800, 800, 2500, 6000, 12000]);
    });

    it('goes back to the saved corners when Escape gives up a drag on the Motion tab’s map', () => {
        const before = device(3, 200, 800, 2500, 6000, 12000);
        open(before);
        const held = grabOnMotionMap();
        held.to(900);
        expect(shownCorners()).toEqual([800, 800, 2500, 6000, 12000]);

        fireEvent.keyDown(window, { key: 'Escape' });
        held.to(950);
        held.release();

        expect(engine.corners).toEqual([200, 800, 2500, 6000, 12000]);
        expect(shownCorners()).toEqual([200, 800, 2500, 6000, 12000]);
        expect(savedValues()).toEqual(before);
        expect(undoDepth()).toBe(0);
    });

    it('goes back to the saved corners when the display goes away mid-drag', () => {
        const before = device(2, 200, 800, 2500, 6000, 12000);
        open(before);
        grab(0, 200).to(7000);

        cleanup();

        expect(engine.corners).toEqual([200, 800, 2500, 6000, 12000]);
        expect(savedValues()).toEqual(before);
    });

    it('goes back to the saved corners when the write is refused', async () => {
        const before = device(2, 200, 800, 2500, 6000, 12000);
        open(before);
        const held = grab(0, 200);
        held.to(7000);
        agentProjectRepairStateStore.set({
            audioGraphValid: false,
            detectedRevision: 'repair-revision',
            inspectionAvailable: true,
            projectInvariantsValid: false,
            rawProjectRetained: true,
            repairCandidates: [],
            status: 'repair-required',
        });

        held.release();

        await waitFor(() => expect(notices).toHaveBeenCalled());
        await waitFor(() => expect(engine.corners).toEqual([200, 800, 2500, 6000, 12000]));
        expect(shownCorners()).toEqual([200, 800, 2500, 6000, 12000]);
        expect(savedValues()).toEqual(before);
        expect(undoDepth()).toBe(0);
    });

    it.each([
        { direction: 'down takes the lower', to: 300, expected: device(3, 300, 800, 2500, 6000, 12000) },
        { direction: 'up takes the upper', to: 2000, expected: device(3, 800, 2000, 2500, 6000, 12000) },
    ])('tells two crossovers on one value apart: $direction', async ({ to, expected }) => {
        open(device(3, 800, 800, 2500, 6000, 12000));

        drag(1, 800, to);

        await savedAs(expected);
        expect(shownCorners()).toEqual(KEYS.map((key) => expected[key]));
    });

    it.each([
        { group: 'Bands', chosen: '3', before: '1', paramId: 'bandCount', value: 3 },
        { group: 'Slope', chosen: '36', before: '24', paramId: 'crossoverSlope', value: 2 },
        { group: 'Crossover type', chosen: 'Linear', before: 'LR4', paramId: 'crossoverMode', value: 1 },
        { group: 'Routing', chosen: 'Parallel', before: 'Serial', paramId: 'globalRouting', value: 1 },
    ])('makes $group $chosen one undo step, and pressing it again none', async (choice) => {
        const { group, chosen, before, paramId, value } = choice;
        open({});
        const key = deviceKey(group, chosen);

        fireEvent.click(key);
        await savedAs({ [paramId]: value });

        fireEvent.click(key);
        await settle();
        expect(undoDepth()).toBe(1);

        await act(() => undo());

        expect(savedValues()).toEqual({});
        expect(deviceKey(group, before)).toHaveAttribute('aria-pressed', 'true');
        expect(key).toHaveAttribute('aria-pressed', 'false');

        await act(() => redo());

        expect(savedValues()).toEqual({ [paramId]: value });
        expect(key).toHaveAttribute('aria-pressed', 'true');
    });

    it('moves focus to the chosen station when an undo takes the focused band away', async () => {
        open(device(3, 200, 800, 2500, 6000, 12000));
        fireEvent.click(deviceKey('Bands', '4'));
        await savedAs(device(4, 200, 800, 2500, 6000, 12000));
        act(() => screen.getByRole('button', { name: /^Band 4 Drive/ }).focus());

        await act(() => undo());

        await waitFor(() => expect(screen.getByRole('button', { name: /^Band 1 Drive/ })).toHaveFocus());
        expect(screen.queryByRole('button', { name: /^Band 4 Drive/ })).not.toBeInTheDocument();
    });

    it('moves focus to the path when an undo takes Parallel away from a focused split', async () => {
        open({ globalRouting: 0, bandCount: 3 });
        fireEvent.click(deviceKey('Routing', 'Parallel'));
        await savedAs({ globalRouting: 1, bandCount: 3 });
        act(() => screen.getByRole('slider', { name: 'Crossover 1' }).focus());

        await act(() => undo());

        await waitFor(() => expect(screen.getByRole('button', { name: /^Band 1 Drive/ })).toHaveFocus());
        expect(screen.queryByRole('slider', { name: 'Crossover 1' })).not.toBeInTheDocument();
    });

    it('moves focus to the path when an undo takes away the band of a focused mute key', async () => {
        open(device(3, 200, 800, 2500, 6000, 12000));
        fireEvent.click(deviceKey('Bands', '4'));
        await savedAs(device(4, 200, 800, 2500, 6000, 12000));
        act(() => screen.getByRole('button', { name: 'Mute band 4' }).focus());

        await act(() => undo());

        await waitFor(() => expect(screen.getByRole('button', { name: /^Band 1 Drive/ })).toHaveFocus());
        expect(screen.queryByRole('button', { name: 'Mute band 4' })).not.toBeInTheDocument();
    });

    it('keeps focus in the path when an undo of routing swaps the narrow layout for the wide one', async () => {
        // Wide enough for the path beside its strips in Serial, and not in Parallel.
        layout.width = 1000;
        open({ globalRouting: 0, bandCount: 3 });
        fireEvent.click(deviceKey('Routing', 'Parallel'));
        await savedAs({ globalRouting: 1, bandCount: 3 });
        const narrowCell = screen.getByRole('button', { name: /^Band 1 Filter/ });
        act(() => narrowCell.focus());

        await act(() => undo());

        await waitFor(() => expect(screen.getByRole('button', { name: /^Band 1 Drive/ })).toHaveFocus());
        expect(narrowCell).not.toBeInTheDocument();
    });

    it.each([
        { where: 'on another key', leave: () => deviceKey('Slope', '24').focus() },
        { where: 'nowhere', leave: () => screen.getByRole('button', { name: /^Band 4 Drive/ }).blur() },
    ])('leaves focus $where when an undo takes away the band it had left', async ({ leave }) => {
        open(device(3, 200, 800, 2500, 6000, 12000));
        fireEvent.click(deviceKey('Bands', '4'));
        await savedAs(device(4, 200, 800, 2500, 6000, 12000));
        act(() => screen.getByRole('button', { name: /^Band 4 Drive/ }).focus());
        act(leave);
        const holder = document.activeElement;

        await act(() => undo());

        await waitFor(() => expect(screen.queryByRole('button', { name: /^Band 4 Drive/ })).not.toBeInTheDocument());
        expect(document.activeElement).toBe(holder);
    });

    it('switches from LR4 to Linear and back on the panel’s own track and device', async () => {
        const tracks = ['guitar', 'bass'].map((id) => {
            const devices = [
                { id: `${id}-bacteria`, name: 'Bacteria', type: 'bacteria', bypassed: false, parameterValues: {} },
            ];
            return { ...createTrack({ id, name: id, kind: 'audio' }), devices };
        });
        trackStore.set({ tracks, selectedTrackId: 'guitar', ghostClips: [] });
        render(
            <>
                <section aria-label="Guitar effect">
                    <BacteriaPanel deviceId="guitar-bacteria" />
                </section>
                <section aria-label="Bass effect">
                    <BacteriaPanel deviceId="bass-bacteria" />
                </section>
            </>,
            { wrapper: TooltipProvider }
        );
        const bass = within(screen.getByRole('region', { name: 'Bass effect' }));
        const guitar = within(screen.getByRole('region', { name: 'Guitar effect' }));
        const lr4 = bass.getByRole('button', { name: 'LR4', pressed: true });
        const linear = bass.getByRole('button', { name: 'Linear', pressed: false });
        const sent = () => vi.mocked(readAudioEngine().updateDeviceParam).mock.calls.map((call) => call.slice(0, 4));

        fireEvent.click(linear);

        expect(linear).toHaveAttribute('aria-pressed', 'true');
        expect(lr4).toHaveAttribute('aria-pressed', 'false');
        expect(guitar.getByRole('button', { name: 'LR4' })).toHaveAttribute('aria-pressed', 'true');
        await waitFor(() => expect(sent()).toEqual([['bass', 'bass-bacteria', 'crossoverMode', 1]]));

        fireEvent.click(lr4);

        expect(lr4).toHaveAttribute('aria-pressed', 'true');
        expect(linear).toHaveAttribute('aria-pressed', 'false');
        await waitFor(() =>
            expect(sent()).toEqual([
                ['bass', 'bass-bacteria', 'crossoverMode', 1],
                ['bass', 'bass-bacteria', 'crossoverMode', 0],
            ])
        );
    });
});
