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
import { createTrack, getArrangementHandlers, persistBridgedDeviceParameter } from '#/modules/Arrangement/useCases';
import { initEngineDeviceCollaborators, readAudioEngine } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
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
import { orderDeviceParametersForReplay } from '#/utils/devicePatchPrecedence';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { bacteriaStore, getBacteriaState } from '../../../stores/bacteriaStore';
import { bacteriaParameterPersistencePort } from '../../../useCases/bacteriaParameterPersistencePort';
import { getBacteriaHandlers } from '../../../useCases/getBacteriaHandlers';
import { BacteriaPanel } from '../BacteriaPanel';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

const DEVICE_ID = 'bacteria-crossover';
const TRACK_ID = 'crossover-track';
const KEYS = ['crossoverFreq1', 'crossoverFreq2', 'crossoverFreq3', 'crossoverFreq4', 'crossoverFreq5'] as const;
const WIDTH = 1000;

/** The engine's corners, moved by its own rule: a written corner keeps its value and the others yield. */
function createEngine() {
    const corners = [200, 800, 2500, 6000, 12000];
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

let engine = createEngine();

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
        for (const [paramId, value] of Object.entries(patch)) {
            if (typeof value === 'number') {
                engine.write(paramId, value);
            }
        }
    });
}

function device(bandCount: number, ...corners: number[]): Record<string, number> {
    return { bandCount, ...Object.fromEntries(corners.map((value, index) => [KEYS[index]!, value])) };
}

/** Open a project that saves these values; the engine builds the device from them. */
function open(parameterValues: Record<string, number>): HTMLElement {
    const track: Track = createTrack({ id: TRACK_ID, name: 'Guitar', kind: 'audio' });
    const devices = [{ id: DEVICE_ID, name: 'Bacteria', type: 'bacteria', bypassed: false, parameterValues }];
    trackStore.set({ tracks: [{ ...track, devices }], selectedTrackId: TRACK_ID, ghostClips: [] });
    engine = createEngine();
    for (const [paramId, value] of orderDeviceParametersForReplay('bacteria', parameterValues)) {
        engine.write(paramId, value);
    }
    return render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider }).container;
}

function savedValues(): Record<string, number> {
    flushAutomergeStorageWrites();
    const root = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root');
    const saved = root?.tracks.tracks[0]?.devices[0];
    if (!saved) {
        throw new Error('Expected the Bacteria device in the project');
    }
    return { ...saved.parameterValues };
}

function shownCorners(): number[] {
    const { patch } = getBacteriaState(DEVICE_ID);
    return KEYS.map((key) => patch[key]);
}

function undoDepth(): number {
    return undoStore.value?.past.length ?? 0;
}

function xOf(frequency: number): number {
    return (Math.log10(frequency / 20) / 3) * WIDTH;
}

/** Press the on-screen crossover at `handle` and return the moves and endings of that one drag. */
function grab(container: HTMLElement, handle: number, from: number) {
    const line = container.querySelectorAll<HTMLElement>('.cursor-ew-resize')[handle];
    const display = line?.parentElement;
    if (!line || !display) {
        throw new Error(`Expected crossover ${handle + 1} on screen`);
    }
    display.getBoundingClientRect = () => new DOMRect(0, 0, WIDTH, 80);
    fireEvent.pointerDown(line, { clientX: xOf(from), pointerId: 1 });
    return {
        to(frequency: number): void {
            fireEvent.pointerMove(display, { clientX: xOf(frequency), pointerId: 1 });
        },
        release(): void {
            fireEvent.pointerUp(display, { pointerId: 1 });
        },
    };
}

function drag(container: HTMLElement, handle: number, from: number, to: number): void {
    const held = grab(container, handle, from);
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

    it('stops at the neighbour, saves one step, survives a reopen, and undoes and redoes whole', async () => {
        const before = device(3, 200, 800, 2500, 6000, 12000);
        const after = device(3, 800, 800, 2500, 6000, 12000);
        const container = open(before);

        drag(container, 0, 200, 5000);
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

    it('follows a drag past the neighbour and back without saving anything', async () => {
        const before = device(3, 200, 800, 2500, 6000, 12000);
        const container = open(before);
        const held = grab(container, 0, 200);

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
        const container = open(before);

        drag(container, 0, 200, 3000);
        await savedAs(after);

        expect(shownCorners()[0]).toBe(3000);
        expect(engine.corners).toEqual([3000, 3000, 3000, 6000, 12000]);
        expect(playedAfterReopen({ ...savedValues(), bandCount: 3 })).toEqual(engine.corners);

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
    ])('shows what plays for $name, rewriting them only with the first move', async ({ saved, played, moved }) => {
        const container = open(saved);

        expect(shownCorners()).toEqual(played);
        expect(savedValues()).toEqual(saved);
        expect(undoDepth()).toBe(0);

        drag(container, 0, played[0]!, 200);
        await savedAs(moved);
        expect(engine.corners).toEqual(playedAfterReopen(moved));

        await act(() => undo());

        expect(savedValues()).toEqual(saved);
        expect(engine.corners).toEqual(played);
        expect(shownCorners()).toEqual(played);

        await act(() => redo());

        expect(savedValues()).toEqual(moved);
        expect(engine.corners).toEqual(playedAfterReopen(moved));
    });

    it('goes back to the saved corners when Escape gives a drag up', () => {
        const before = device(2, 200, 800, 2500, 6000, 12000);
        const container = open(before);
        const held = grab(container, 0, 200);
        held.to(7000);

        fireEvent.keyDown(window, { key: 'Escape' });
        held.to(9000);
        held.release();

        expect(engine.corners).toEqual([200, 800, 2500, 6000, 12000]);
        expect(shownCorners()).toEqual([200, 800, 2500, 6000, 12000]);
        expect(savedValues()).toEqual(before);
        expect(undoDepth()).toBe(0);
    });

    it('goes back to the saved corners when the display goes away mid-drag', () => {
        const before = device(2, 200, 800, 2500, 6000, 12000);
        const container = open(before);
        grab(container, 0, 200).to(7000);

        cleanup();

        expect(engine.corners).toEqual([200, 800, 2500, 6000, 12000]);
        expect(savedValues()).toEqual(before);
    });

    it('goes back to the saved corners when the write is refused', async () => {
        const before = device(2, 200, 800, 2500, 6000, 12000);
        const container = open(before);
        const held = grab(container, 0, 200);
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
        const container = open(device(3, 800, 800, 2500, 6000, 12000));

        drag(container, 1, 800, to);

        await savedAs(expected);
        expect(shownCorners()).toEqual(KEYS.map((key) => expected[key]));
    });

    it.each([
        { chosen: '3 bands', before: '1 band', paramId: 'bandCount', value: 3 },
        { chosen: '36 dB', before: '24 dB', paramId: 'crossoverSlope', value: 2 },
        { chosen: 'Linear', before: 'LR4', paramId: 'crossoverMode', value: 1 },
        { chosen: 'Parallel', before: 'Serial', paramId: 'globalRouting', value: 1 },
    ])('makes $chosen one undo step, and pressing it again none', async ({ chosen, before, paramId, value }) => {
        open({});
        const key = screen.getByRole('button', { name: chosen });

        fireEvent.click(key);
        await savedAs({ [paramId]: value });

        fireEvent.click(key);
        await settle();
        expect(undoDepth()).toBe(1);

        await act(() => undo());

        expect(savedValues()).toEqual({});
        expect(screen.getByRole('button', { name: before })).toHaveAttribute('aria-pressed', 'true');
        expect(key).toHaveAttribute('aria-pressed', 'false');

        await act(() => redo());

        expect(savedValues()).toEqual({ [paramId]: value });
        expect(key).toHaveAttribute('aria-pressed', 'true');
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
