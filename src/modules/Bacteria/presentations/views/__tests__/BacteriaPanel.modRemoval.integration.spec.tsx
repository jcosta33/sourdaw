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
import { createTrack, getArrangementHandlers } from '#/modules/Arrangement/useCases';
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
import { mapBacteriaModAssignments } from '../../../models/BacteriaModulationIds';
import { type BacteriaModAssignment } from '../../../models/BacteriaPatch';
import { bacteriaStore, getBacteriaState } from '../../../stores/bacteriaStore';
import { getBacteriaHandlers } from '../../../useCases/getBacteriaHandlers';
import { BacteriaPanel } from '../BacteriaPanel';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

const DEVICE_ID = 'bacteria-routes';
const TRACK_ID = 'routes-track';

const route = (sourceId: string, targetParam: string, amount: number): BacteriaModAssignment => ({
    sourceId,
    targetParam,
    amount,
    bipolar: true,
});

const DRIVE = route('lfo1', 'band0_drive', 0.5);
const CUTOFF = route('env', 'band0_filterCutoff', 0.25);
const GAIN = route('macro1', 'band0_gain', -0.3);

/** What the dock writes for these choices. */
const ADDED = route('lorenz', 'band0_drive', 0.75);
const SECOND = route('lfo2', 'band0_drive', -0.5);

const DRIVE_KEY = 'Remove LFO 1 from Band 1 Drive, +50%';
const CUTOFF_KEY = 'Remove Envelope from Band 1 Cutoff, +25%';
const GAIN_KEY = 'Remove Macro 1 from Band 1 Gain, −30%';

/** Routes into the mix and into band 2, which band 1's list leaves out. */
const MIX = route('lorenz', 'mix', 1);
const OTHER_BAND = route('lfo2', 'band1_drive', 0.1);

/** The tables the engine was handed, in order. */
const engineTables: unknown[] = [];

function observeEngine(): void {
    const wire = vi.spyOn(readAudioEngine(), 'setUseCaseDeviceCollaborators');
    initEngineDeviceCollaborators();
    if (!wire.mock.calls[0]?.[0]) {
        throw new Error('Expected the AudioEngine parameter receipt wiring');
    }
    vi.spyOn(readAudioEngine(), 'updateDevicePatch').mockImplementation((_trackId, _deviceId, patch) => {
        if ('modAssignments' in patch) {
            engineTables.push(patch.modAssignments);
        }
    });
}

/** Open a project that saves these routes. */
function open(routes: BacteriaModAssignment[]): void {
    const track: Track = createTrack({ id: TRACK_ID, name: 'Guitar', kind: 'audio' });
    const devices = [
        {
            id: DEVICE_ID,
            name: 'Bacteria',
            type: 'bacteria',
            bypassed: false,
            parameterValues: {},
            deviceState: toBacteriaModAssignmentsState(routes),
        },
    ];
    trackStore.set({ tracks: [{ ...track, devices }], selectedTrackId: TRACK_ID, ghostClips: [] });
    flushAutomergeStorageWrites();
    render(<BacteriaPanel deviceId={DEVICE_ID} />, { wrapper: TooltipProvider });
    engineTables.length = 0;
}

/** The routes in the document as committed: reading them does not push queued writes into it. */
function savedRoutes(): BacteriaModAssignment[] | null {
    const root = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root');
    return fromBacteriaModAssignmentsState(root?.tracks.tracks[0]?.devices[0]?.deviceState);
}

/** What the panel, the saved project and the engine hold, and how many undo steps stand. */
function held() {
    return {
        steps: undoStore.value?.past.length ?? 0,
        panel: getBacteriaState(DEVICE_ID).patch.modAssignments,
        saved: savedRoutes(),
        engine: engineTables.at(-1),
    };
}

/** All three hold these routes, after this many undo steps. */
function holding(routes: BacteriaModAssignment[], steps: number): ReturnType<typeof held> {
    return { steps, panel: routes, saved: routes, engine: mapBacteriaModAssignments(routes) };
}

const removeKey = (name: string) => screen.getByRole('button', { name });
const addKey = () => screen.getByRole('button', { name: 'Add' });
const dockRemoveKeys = () => screen.getAllByRole('button', { name: '×' });

/** Signal's Add opens the dock in Motion, aimed at the chosen band. */
const openDock = () => fireEvent.click(addKey());

function addFromDock({ sourceId, targetParam, amount }: BacteriaModAssignment): void {
    fireEvent.change(screen.getByLabelText('Modulation source'), { target: { value: sourceId } });
    fireEvent.change(screen.getByLabelText('Modulation target'), { target: { value: targetParam } });
    fireEvent.change(screen.getByLabelText('Modulation depth'), { target: { value: String(amount) } });
    fireEvent.click(addKey());
}

function refuseWrites(): void {
    agentProjectRepairStateStore.set({
        audioGraphValid: false,
        detectedRevision: 'repair-revision',
        inspectionAvailable: true,
        projectInvariantsValid: false,
        rawProjectRetained: true,
        repairCandidates: [],
        status: 'repair-required',
    });
}

const notices = vi.fn<(notice: NotifyPayload) => void>();
const noticeBus = createEventBus<{
    'ui.notify': NotifyPayload;
    'ui.confirm': ConfirmPayload;
    'ui.prompt': PromptPayload;
}>();
noticeBus.on('ui.notify', notices);

describe('Bacteria modulation routes', () => {
    beforeEach(async () => {
        fillAudioEngineToken();
        notices.mockReset();
        setNotificationEventBus(noticeBus);
        observeEngine();
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        const project = runProjectLoadTransaction();
        expect(await project.prepare()).toBe(true);
        expect(project.activate()).toBe(true);
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Bacteria modulation removal');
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

    it('removes the middle route in one step, and undoes and redoes it in its place', async () => {
        open([DRIVE, CUTOFF, GAIN]);

        fireEvent.click(removeKey(CUTOFF_KEY));
        await waitFor(() => expect(held()).toEqual(holding([DRIVE, GAIN], 1)));

        await act(() => undo());
        await waitFor(() => expect(held()).toEqual(holding([DRIVE, CUTOFF, GAIN], 0)));

        await act(() => redo());
        await waitFor(() => expect(held()).toEqual(holding([DRIVE, GAIN], 1)));
    });

    it('removes the pressed route where its row stands apart from its place in the table', async () => {
        open([MIX, DRIVE, OTHER_BAND, CUTOFF, GAIN]);

        fireEvent.click(removeKey(CUTOFF_KEY));

        await waitFor(() => expect(held()).toEqual(holding([MIX, DRIVE, OTHER_BAND, GAIN], 1)));
    });

    it('removes the second of two equal routes when its key is pressed', async () => {
        open([DRIVE, CUTOFF, DRIVE]);

        fireEvent.click(screen.getAllByRole('button', { name: DRIVE_KEY })[1]!);

        await waitFor(() => expect(held()).toEqual(holding([DRIVE, CUTOFF], 1)));
    });

    it('keeps focus in the list when an undo takes the focused row away', async () => {
        open([DRIVE]);
        openDock();
        addFromDock(ADDED);
        await waitFor(() => expect(held()).toEqual(holding([DRIVE, ADDED], 1)));
        fireEvent.click(screen.getByRole('tab', { name: 'Signal' }));

        const added = removeKey('Remove Lorenz from Band 1 Drive, +75%');
        act(() => added.focus());
        await act(() => undo());

        await waitFor(() => expect(removeKey(DRIVE_KEY)).toHaveFocus());
    });

    it('removes the two pressed routes in two steps when the presses come quickly', async () => {
        open([DRIVE, CUTOFF, GAIN]);

        fireEvent.click(removeKey(DRIVE_KEY));
        fireEvent.click(removeKey(CUTOFF_KEY));
        await waitFor(() => expect(held()).toEqual(holding([GAIN], 2)));

        await act(() => undo());
        await waitFor(() => expect(held()).toEqual(holding([CUTOFF, GAIN], 1)));
    });

    it('keeps the saved routes and says so when the write is refused', async () => {
        open([DRIVE, CUTOFF]);
        refuseWrites();

        fireEvent.click(removeKey(DRIVE_KEY));

        await waitFor(() => expect(notices).toHaveBeenCalled());
        expect(getBacteriaState(DEVICE_ID).patch.modAssignments).toEqual([DRIVE, CUTOFF]);
        // A write the refusal had left queued would reach the document here.
        flushAutomergeStorageWrites();
        expect(savedRoutes()).toEqual([DRIVE, CUTOFF]);
        expect(engineTables).toEqual([]);
        expect(undoStore.value?.past.length ?? 0).toBe(0);
    });

    it('moves focus to the next remove key, then to Add', async () => {
        open([DRIVE, CUTOFF, GAIN]);
        const list = () => screen.getByRole('list', { name: 'Moving band 1' });

        removeKey(CUTOFF_KEY).focus();
        fireEvent.click(removeKey(CUTOFF_KEY));

        await waitFor(() => expect(removeKey(GAIN_KEY)).toHaveFocus());
        expect(within(list()).getAllByRole('listitem')).toHaveLength(2);

        fireEvent.click(removeKey(GAIN_KEY));

        await waitFor(() => expect(screen.getByRole('button', { name: 'Add' })).toHaveFocus());
    });

    it('leaves focus alone once it has moved on before the row is gone', async () => {
        open([DRIVE, CUTOFF]);

        removeKey(CUTOFF_KEY).focus();
        fireEvent.click(removeKey(CUTOFF_KEY));
        act(() => addKey().focus());
        await waitFor(() => expect(held()).toEqual(holding([DRIVE], 1)));
        act(() => addKey().blur());

        await act(() => undo());
        await waitFor(() => expect(held()).toEqual(holding([DRIVE, CUTOFF], 0)));

        expect(document.body).toHaveFocus();
    });

    it('takes every add and remove as its own step, undone and redone in order', async () => {
        open([DRIVE, CUTOFF]);

        fireEvent.click(removeKey(DRIVE_KEY));
        await waitFor(() => expect(held()).toEqual(holding([CUTOFF], 1)));
        openDock();
        addFromDock(ADDED);
        await waitFor(() => expect(held()).toEqual(holding([CUTOFF, ADDED], 2)));
        fireEvent.click(dockRemoveKeys()[0]!);
        await waitFor(() => expect(held()).toEqual(holding([ADDED], 3)));

        const history = [[DRIVE, CUTOFF], [CUTOFF], [CUTOFF, ADDED], [ADDED]];
        for (const steps of [2, 1, 0]) {
            await act(() => undo());
            await waitFor(() => expect(held()).toEqual(holding(history[steps]!, steps)));
            expect(dockRemoveKeys()).toHaveLength(history[steps]!.length);
        }
        for (const steps of [1, 2, 3]) {
            await act(() => redo());
            await waitFor(() => expect(held()).toEqual(holding(history[steps]!, steps)));
            expect(dockRemoveKeys()).toHaveLength(history[steps]!.length);
        }
    });

    it('keeps both routes when two adds come quickly, one step each', async () => {
        open([DRIVE]);
        openDock();

        addFromDock(ADDED);
        addFromDock(SECOND);
        await waitFor(() => expect(held()).toEqual(holding([DRIVE, ADDED, SECOND], 2)));

        await act(() => undo());
        await waitFor(() => expect(held()).toEqual(holding([DRIVE, ADDED], 1)));
    });

    it.each([
        { first: 'add', between: [DRIVE, ADDED] },
        { first: 'remove', between: [] },
    ])('takes both presses in order when $first is pressed first', async ({ first, between }) => {
        open([DRIVE]);
        openDock();
        const remove = () => fireEvent.click(dockRemoveKeys()[0]!);
        const add = () => addFromDock(ADDED);
        const presses = first === 'add' ? [add, remove] : [remove, add];

        for (const press of presses) {
            press();
        }
        await waitFor(() => expect(held()).toEqual(holding([ADDED], 2)));

        await act(() => undo());
        await waitFor(() => expect(held()).toEqual(holding(between, 1)));
    });

    it('shows nothing unsaved and says so when an add is refused', async () => {
        open([DRIVE]);
        openDock();
        refuseWrites();

        addFromDock(ADDED);

        await waitFor(() => expect(notices).toHaveBeenCalled());
        expect(getBacteriaState(DEVICE_ID).patch.modAssignments).toEqual([DRIVE]);
        expect(dockRemoveKeys()).toHaveLength(1);
        flushAutomergeStorageWrites();
        expect(savedRoutes()).toEqual([DRIVE]);
        expect(engineTables).toEqual([]);
        expect(undoStore.value?.past.length ?? 0).toBe(0);
    });

    it('holds the table at 64 routes when two adds come quickly', async () => {
        const nearlyFull = Array.from({ length: 63 }, () => DRIVE);
        open(nearlyFull);
        openDock();

        addFromDock(ADDED);
        addFromDock(SECOND);

        await waitFor(() =>
            expect(notices).toHaveBeenCalledWith(
                expect.objectContaining({ message: 'Bacteria takes at most 64 modulation routes.' })
            )
        );
        await waitFor(() => expect(held()).toEqual(holding([...nearlyFull, ADDED], 1)));
    });
});
