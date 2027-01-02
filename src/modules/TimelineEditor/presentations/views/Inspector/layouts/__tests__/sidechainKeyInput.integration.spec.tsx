import { clone } from '@automerge/automerge';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { useStore } from '#/infra/store/useStore';
import { type Track, trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, getPluginById, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import * as command from '#/modules/Command/useCases';
import { actionHistoryStore, agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    captureProjectIdentity,
    clearActionHistory,
    createCrdtDoc,
    getCrdtDoc,
    markActionHistoryEntryReverted,
    mutateCrdtDoc,
    projectCrdtToStores,
    recordActionHistoryEntry,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDoc,
    resetCrdtProjectAuthority,
    settlePendingProjectWritesAndCaptureRevision,
    transactSnapshot,
} from '#/modules/CrdtDocument/useCases';
import { runProjectLoadTransaction, setProjectIdentityTransitionDependencies } from '#/modules/Project/useCases';
import { sidechainStore, type SidechainStoreState } from '#/modules/Routing/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { resolveDeviceLayout } from '../../deviceLayoutRegistry';

import '../CompressorLayout';

type SidechainRoute = SidechainStoreState['routes'][number];
type RawDocument = {
    tracks: { tracks: Track[] };
    sidechainRoutes?: { routes?: SidechainRoute[] };
};

const engine = vi.hoisted(() => ({
    wireSidechainRoute: vi.fn<(sourceTrackId: string, targetTrackId: string, targetDeviceId: string) => void>(),
    unwireSidechainRoute: vi.fn<(sourceTrackId: string, targetDeviceId: string) => void>(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    wireSidechainRoute: engine.wireSidechainRoute,
    unwireSidechainRoute: engine.unwireSidechainRoute,
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

const RegisteredSidechainCompressorLayout = (() => {
    const layout = resolveDeviceLayout('builtin-sidechain-compressor');
    if (!layout) {
        throw new Error('Missing registered Sidechain Compressor layout');
    }
    return layout;
})();

const noMetadata = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

function makeTrack(id: string, name: string, overrides: Partial<Track> = {}): Track {
    return {
        id,
        name,
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#00ff88',
        clips: [],
        devices: [],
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
        ...overrides,
    };
}

function rawRoutes(): SidechainRoute[] {
    const doc = getCrdtDoc<RawDocument>('root');
    if (!doc) {
        throw new Error('Expected real root document');
    }
    return structuredClone(doc.sidechainRoutes?.routes ?? []);
}

function projectedRoutes(): SidechainRoute[] {
    return structuredClone(sidechainStore.value?.routes ?? []);
}

function Inspector() {
    const state = useStore(trackStore);
    const track = state.tracks.find((candidate) => candidate.id === 'bass');
    const device = track?.devices.find((candidate) => candidate.id === 'sc-1');
    const descriptor = getPluginById('builtin-sidechain-compressor');
    if (!track || !device || !descriptor) {
        throw new Error('Expected seeded bass track and sidechain compressor');
    }
    return (
        <RegisteredSidechainCompressorLayout trackId={track.id} device={device} parameters={descriptor.parameters} />
    );
}

async function holdRootSnapshot(replaceRoot: boolean, removedTrackId?: string) {
    let release!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
        markStarted = resolve;
    });
    const held = new Promise<void>((resolve) => {
        release = resolve;
    });
    const transaction = transactSnapshot(async (snapshotTransaction) => {
        mutateCrdtDoc({ id: 'root', changeFn: () => {}, snapshotTransaction });
        markStarted();
        await held;
        if (removedTrackId !== undefined) {
            mutateCrdtDoc<RawDocument>({
                id: 'root',
                changeFn: (doc) => {
                    const index = doc.tracks.tracks.findIndex((track) => track.id === removedTrackId);
                    if (index === -1) {
                        throw new Error('Expected snapshot predecessor to remove an existing track');
                    }
                    doc.tracks.tracks.splice(index, 1);
                },
                snapshotTransaction,
            });
            trackStore.hydrate({ keepLocalRuntimeState: true });
        }
        if (replaceRoot) {
            const root = getCrdtDoc('root');
            if (!root) {
                throw new Error('Expected root before replacement');
            }
            replaceCrdtDoc({ id: 'root', doc: clone(root), snapshotTransaction });
            projectCrdtToStores();
        }
    });
    await started;
    return { release, transaction };
}

describe('Sidechain compressor Key Input through real Command, CRDT, store, and undo/redo', () => {
    beforeEach(async () => {
        vi.clearAllMocks();
        fillAudioEngineToken();
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Sidechain Key Input');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        clearHandlerRegistry();
        setArrangementEventBus({ emit: vi.fn(() => Promise.resolve()) });
        registerHandlerMap(getArrangementHandlers());
        command.clearUndoHistory();
        command.resetActionReplayAuthority();
        clearActionHistory();
        command.setActionHistoryMetadataPort({
            record: recordActionHistoryEntry,
            markReverted: markActionHistoryEntryReverted,
            clear: clearActionHistory,
        });
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        agentProjectRepairStateStore.set(null);
        command.productionBriefAdmissionPort.setGuard(() => ({ allowsCurrent: () => true }));
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);

        trackStore.set({
            tracks: [
                makeTrack('bass', 'Bass', {
                    devices: [
                        {
                            id: 'sc-1',
                            name: 'Sidechain Compressor',
                            type: 'builtin-sidechain-compressor',
                            bypassed: false,
                            parameterValues: {},
                        },
                    ],
                }),
                makeTrack('drums', 'Drums'),
                makeTrack('perc', 'Percussion'),
            ],
            selectedTrackId: 'bass',
            ghostClips: [],
        });
        sidechainStore.set({ routes: [] });
        settlePendingProjectWritesAndCaptureRevision();

        engine.wireSidechainRoute.mockImplementation(() => {
            expect(rawRoutes()).toEqual(projectedRoutes());
        });
        engine.unwireSidechainRoute.mockImplementation(() => {
            expect(rawRoutes()).toEqual(projectedRoutes());
        });
    });

    afterEach(() => {
        cleanup();
        command.setActionHistoryMetadataPort(noMetadata);
        command.productionBriefAdmissionPort.setGuard(() => ({ allowsCurrent: () => true }));
        command.clearUndoHistory();
        command.resetActionReplayAuthority();
        clearActionHistory();
        clearHandlerRegistry();
        agentProjectRepairStateStore.set(null);
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        sidechainStore.set({ routes: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        vi.restoreAllMocks();
    });

    it('assigns a key after commit, switches A -> B with one undo/redo step, and clears restoring exact route ID and gain', async () => {
        render(<Inspector />);
        const select = screen.getByLabelText('Key Input');
        expect(select).toHaveValue('');

        // Assign Drums
        fireEvent.change(select, { target: { value: 'drums' } });
        await waitFor(() => expect(rawRoutes()).toHaveLength(1));
        const routeA = rawRoutes()[0]!;
        expect(routeA).toMatchObject({
            sourceTrackId: 'drums',
            targetTrackId: 'bass',
            targetDeviceId: 'sc-1',
            targetParameterId: 'threshold',
            gain: 1,
            tap: 'pre-fader',
        });
        expect(projectedRoutes()).toEqual([routeA]);
        expect(engine.wireSidechainRoute).toHaveBeenCalledWith('drums', 'bass', 'sc-1', 'pre-fader');
        expect(select).toHaveValue('drums');
        expect(screen.getByTestId('sidechain-key-status')).toHaveTextContent('Connected: Drums (pre-fader)');

        // Switch Drums -> Percussion atomically
        engine.wireSidechainRoute.mockClear();
        engine.unwireSidechainRoute.mockClear();
        fireEvent.change(select, { target: { value: 'perc' } });
        await waitFor(() => expect(rawRoutes()[0]?.sourceTrackId).toBe('perc'));
        const routeB = rawRoutes()[0]!;
        expect(rawRoutes()).toEqual([routeB]);
        expect(projectedRoutes()).toEqual([routeB]);
        expect(engine.unwireSidechainRoute).toHaveBeenCalledWith('drums', 'sc-1');
        expect(engine.wireSidechainRoute).toHaveBeenCalledWith('perc', 'bass', 'sc-1', 'pre-fader');
        expect(engine.unwireSidechainRoute.mock.invocationCallOrder[0]).toBeLessThan(
            engine.wireSidechainRoute.mock.invocationCallOrder[0]!
        );
        expect(select).toHaveValue('perc');

        // One undo restores Drums (exact routeA)
        engine.wireSidechainRoute.mockClear();
        engine.unwireSidechainRoute.mockClear();
        await act(() => command.undo());
        expect(rawRoutes()).toEqual([routeA]);
        expect(projectedRoutes()).toEqual([routeA]);
        expect(select).toHaveValue('drums');
        expect(engine.unwireSidechainRoute).toHaveBeenCalledWith('perc', 'sc-1');
        expect(engine.wireSidechainRoute).toHaveBeenCalledWith('drums', 'bass', 'sc-1', 'pre-fader');

        // One redo restores Percussion (exact routeB)
        engine.wireSidechainRoute.mockClear();
        engine.unwireSidechainRoute.mockClear();
        await act(() => command.redo());
        expect(rawRoutes()).toEqual([routeB]);
        expect(projectedRoutes()).toEqual([routeB]);
        expect(select).toHaveValue('perc');
        expect(engine.unwireSidechainRoute).toHaveBeenCalledWith('drums', 'sc-1');
        expect(engine.wireSidechainRoute).toHaveBeenCalledWith('perc', 'bass', 'sc-1', 'pre-fader');

        // Clear to None, then undo restores exact route ID and custom gain
        const customGainRoute: SidechainRoute = {
            id: 'custom-route-id',
            sourceTrackId: 'drums',
            targetTrackId: 'bass',
            targetDeviceId: 'sc-1',
            targetParameterId: 'threshold',
            gain: 0.42,
            tap: 'post-fader',
        };
        act(() => {
            sidechainStore.set({ routes: [customGainRoute] });
            settlePendingProjectWritesAndCaptureRevision();
        });
        engine.wireSidechainRoute.mockClear();
        engine.unwireSidechainRoute.mockClear();

        fireEvent.change(select, { target: { value: '' } });
        await waitFor(() => expect(rawRoutes()).toEqual([]));
        expect(projectedRoutes()).toEqual([]);
        expect(engine.unwireSidechainRoute).toHaveBeenCalledWith('drums', 'sc-1');
        expect(select).toHaveValue('');

        await act(() => command.undo());
        expect(rawRoutes()).toEqual([customGainRoute]);
        expect(projectedRoutes()).toEqual([customGainRoute]);
        expect(engine.wireSidechainRoute).toHaveBeenCalledWith('drums', 'bass', 'sc-1', 'post-fader');
        expect(select).toHaveValue('drums');
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('refuses a queued key assignment after same-ID project replacement without mutating state or engine', async () => {
        render(<Inspector />);
        const identity = captureProjectIdentity();
        const { release, transaction } = await holdRootSnapshot(true);
        const dispatch = vi.spyOn(command, 'executeUserAppAction');

        try {
            fireEvent.change(screen.getByLabelText('Key Input'), { target: { value: 'drums' } });
            expect(dispatch).toHaveBeenCalledOnce();
        } finally {
            await act(async () => {
                release();
                await transaction;
                await dispatch.mock.results[0]?.value;
            });
        }

        expect(captureProjectIdentity()).not.toBe(identity);
        expect(rawRoutes()).toEqual([]);
        expect(projectedRoutes()).toEqual([]);
        expect(undoStore.value?.past).toEqual([]);
        expect(actionHistoryStore.value?.entries).toEqual([]);
        expect(engine.wireSidechainRoute).not.toHaveBeenCalled();
    });

    it('preserves the exact existing key when its queued replacement source disappears before batch admission', async () => {
        const routeA: SidechainRoute = {
            id: 'queued-route-a',
            sourceTrackId: 'drums',
            targetTrackId: 'bass',
            targetDeviceId: 'sc-1',
            targetParameterId: 'threshold',
            gain: 0.37,
            tap: 'pre-fader',
        };
        sidechainStore.set({ routes: [routeA] });
        settlePendingProjectWritesAndCaptureRevision();
        render(<Inspector />);
        const select = screen.getByLabelText('Key Input');
        expect(select).toHaveValue('drums');
        expect(screen.getByRole('option', { name: 'Percussion' })).toBeEnabled();
        const identity = captureProjectIdentity();
        const { release, transaction } = await holdRootSnapshot(false, 'perc');
        const batch = vi.spyOn(command, 'executeUserAppActionBatch');

        try {
            fireEvent.change(select, { target: { value: 'perc' } });
            expect(batch).toHaveBeenCalledExactlyOnceWith(
                [
                    { type: 'removeSidechainRoute', payload: expect.objectContaining({ routeId: routeA.id }) },
                    {
                        type: 'addSidechainRoute',
                        payload: { sourceTrackId: 'perc', targetTrackId: 'bass', targetDeviceId: 'sc-1' },
                    },
                ],
                expect.objectContaining({ groupLabel: 'Change sidechain key input' })
            );
            expect(rawRoutes()).toEqual([routeA]);
            expect(projectedRoutes()).toEqual([routeA]);
            expect(undoStore.value?.past).toEqual([]);
            expect(actionHistoryStore.value?.entries).toEqual([]);
            expect(engine.wireSidechainRoute).not.toHaveBeenCalled();
            expect(engine.unwireSidechainRoute).not.toHaveBeenCalled();
        } finally {
            await act(async () => {
                release();
                await transaction;
                await batch.mock.results[0]?.value;
            });
        }

        expect(captureProjectIdentity()).toBe(identity);
        expect(getCrdtDoc<RawDocument>('root')?.tracks.tracks.map((track) => track.id)).toEqual(['bass', 'drums']);
        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual(['bass', 'drums']);
        expect(screen.queryByRole('option', { name: 'Percussion' })).not.toBeInTheDocument();
        expect(rawRoutes()).toEqual([routeA]);
        expect(projectedRoutes()).toEqual([routeA]);
        expect(select).toHaveValue('drums');
        expect(screen.getByTestId('sidechain-key-status')).toHaveTextContent('Connected: Drums (pre-fader)');
        expect(undoStore.value?.past).toEqual([]);
        expect(undoStore.value?.future).toEqual([]);
        expect(actionHistoryStore.value?.entries).toEqual([]);
        expect(engine.wireSidechainRoute).not.toHaveBeenCalled();
        expect(engine.unwireSidechainRoute).not.toHaveBeenCalled();
        expect(notifyUser).toHaveBeenCalledWith(expect.any(String), 'warning');
    });

    it('commits a valid queued key switch as one undo group with exact routes on undo and redo', async () => {
        const routeA: SidechainRoute = {
            id: 'queued-valid-route-a',
            sourceTrackId: 'drums',
            targetTrackId: 'bass',
            targetDeviceId: 'sc-1',
            targetParameterId: 'threshold',
            gain: 0.61,
            tap: 'pre-fader',
        };
        sidechainStore.set({ routes: [routeA] });
        settlePendingProjectWritesAndCaptureRevision();
        render(<Inspector />);
        const select = screen.getByLabelText('Key Input');
        expect(select).toHaveValue('drums');
        expect(screen.getByRole('option', { name: 'Percussion' })).toBeEnabled();
        const { release, transaction } = await holdRootSnapshot(false);
        const batch = vi.spyOn(command, 'executeUserAppActionBatch');

        try {
            fireEvent.change(select, { target: { value: 'perc' } });
            expect(batch).toHaveBeenCalledOnce();
            expect(rawRoutes()).toEqual([routeA]);
            expect(projectedRoutes()).toEqual([routeA]);
            expect(undoStore.value?.past).toEqual([]);
            expect(engine.wireSidechainRoute).not.toHaveBeenCalled();
            expect(engine.unwireSidechainRoute).not.toHaveBeenCalled();
        } finally {
            await act(async () => {
                release();
                await transaction;
                await batch.mock.results[0]?.value;
            });
        }

        expect(trackStore.value?.tracks.some((track) => track.id === 'perc')).toBe(true);
        const routeB = rawRoutes()[0]!;
        expect(routeB).toMatchObject({
            id: expect.any(String),
            sourceTrackId: 'perc',
            targetTrackId: 'bass',
            targetDeviceId: 'sc-1',
            targetParameterId: 'threshold',
            gain: 1,
            tap: 'pre-fader',
        });
        expect(routeB.id).not.toBe(routeA.id);
        expect(rawRoutes()).toEqual([routeB]);
        expect(projectedRoutes()).toEqual([routeB]);
        expect(select).toHaveValue('perc');
        expect(screen.getByTestId('sidechain-key-status')).toHaveTextContent('Connected: Percussion (pre-fader)');
        expect(undoStore.value?.past).toHaveLength(2);
        const entries = actionHistoryStore.value?.entries ?? [];
        expect(entries).toHaveLength(2);
        const groupId = entries[0]?.groupId;
        expect(groupId).toEqual(expect.any(String));
        expect(entries.map((entry) => entry.groupId)).toEqual([groupId, groupId]);
        expect(entries.map((entry) => entry.groupLabel)).toEqual([
            'Change sidechain key input',
            'Change sidechain key input',
        ]);
        expect(engine.unwireSidechainRoute).toHaveBeenCalledWith('drums', 'sc-1');
        expect(engine.wireSidechainRoute).toHaveBeenCalledWith('perc', 'bass', 'sc-1', 'pre-fader');

        await act(() => command.undo());
        expect(rawRoutes()).toEqual([routeA]);
        expect(projectedRoutes()).toEqual([routeA]);
        expect(select).toHaveValue('drums');
        expect(screen.getByTestId('sidechain-key-status')).toHaveTextContent('Connected: Drums (pre-fader)');
        expect(undoStore.value?.past).toEqual([]);
        expect(undoStore.value?.future).toHaveLength(2);

        await act(() => command.redo());
        expect(rawRoutes()).toEqual([routeB]);
        expect(projectedRoutes()).toEqual([routeB]);
        expect(select).toHaveValue('perc');
        expect(screen.getByTestId('sidechain-key-status')).toHaveTextContent('Connected: Percussion (pre-fader)');
        expect(undoStore.value?.past).toHaveLength(2);
        expect(undoStore.value?.future).toEqual([]);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('keeps the existing route when target track is frozen and allows clearing to None', async () => {
        const initialRoute: SidechainRoute = {
            id: 'route-frozen',
            sourceTrackId: 'drums',
            targetTrackId: 'bass',
            targetDeviceId: 'sc-1',
            targetParameterId: 'threshold',
            gain: 0.85,
            tap: 'pre-fader',
        };
        sidechainStore.set({ routes: [initialRoute] });
        trackStore.set({
            ...trackStore.value!,
            tracks: trackStore.value!.tracks.map((track) => (track.id === 'bass' ? { ...track, frozen: true } : track)),
        });
        settlePendingProjectWritesAndCaptureRevision();

        render(<Inspector />);
        const select = screen.getByLabelText('Key Input');
        expect(select).toHaveValue('drums');
        expect(select).not.toBeDisabled();

        // jsdom fireEvent.change bypasses the disabled <option> UI guard to exercise handler-level atomic rejection.
        const batchSpy = vi.spyOn(command, 'executeUserAppActionBatch');
        await act(async () => {
            fireEvent.change(select, { target: { value: 'perc' } });
            await batchSpy.mock.results[0]?.value;
        });
        expect(batchSpy).toHaveBeenCalledOnce();
        expect(rawRoutes()).toEqual([initialRoute]);
        expect(projectedRoutes()).toEqual([initialRoute]);
        expect(engine.wireSidechainRoute).not.toHaveBeenCalled();
        expect(engine.unwireSidechainRoute).not.toHaveBeenCalled();
        expect(undoStore.value?.past).toEqual([]);
        expect(notifyUser).toHaveBeenCalledWith(expect.any(String), 'warning');

        // Clearing to None succeeds even while target is frozen
        fireEvent.change(select, { target: { value: '' } });
        await waitFor(() => expect(rawRoutes()).toEqual([]));
        expect(projectedRoutes()).toEqual([]);
        expect(engine.unwireSidechainRoute).toHaveBeenCalledWith('drums', 'sc-1');
    });

    it('switches tap point between pre-fader and post-fader with CRDT persistence, engine wiring, and undo/redo', async () => {
        render(<Inspector />);
        fireEvent.change(screen.getByLabelText('Key Input'), { target: { value: 'drums' } });
        await waitFor(() => expect(rawRoutes()).toHaveLength(1));
        const preRoute = rawRoutes()[0]!;
        expect(preRoute.tap).toBe('pre-fader');

        engine.wireSidechainRoute.mockClear();
        engine.unwireSidechainRoute.mockClear();
        const tapSelect = screen.getByTestId('sidechain-tap-select');
        expect(tapSelect).toHaveValue('pre-fader');

        fireEvent.change(tapSelect, { target: { value: 'post-fader' } });
        await waitFor(() => expect(rawRoutes()[0]?.tap).toBe('post-fader'));
        const postRoute = rawRoutes()[0]!;
        expect(postRoute).toEqual({ ...preRoute, tap: 'post-fader' });
        expect(projectedRoutes()).toEqual([postRoute]);
        expect(screen.getByTestId('sidechain-key-status')).toHaveTextContent('Connected: Drums (post-fader)');
        expect(engine.unwireSidechainRoute).toHaveBeenCalledWith('drums', 'sc-1');
        expect(engine.wireSidechainRoute).toHaveBeenCalledWith('drums', 'bass', 'sc-1', 'post-fader');

        await act(() => command.undo());
        expect(rawRoutes()).toEqual([preRoute]);
        expect(projectedRoutes()).toEqual([preRoute]);
        expect(screen.getByTestId('sidechain-tap-select')).toHaveValue('pre-fader');
        expect(engine.wireSidechainRoute).toHaveBeenCalledWith('drums', 'bass', 'sc-1', 'pre-fader');

        await act(() => command.redo());
        expect(rawRoutes()).toEqual([postRoute]);
        expect(projectedRoutes()).toEqual([postRoute]);
        expect(screen.getByTestId('sidechain-tap-select')).toHaveValue('post-fader');
        expect(engine.wireSidechainRoute).toHaveBeenCalledWith('drums', 'bass', 'sc-1', 'post-fader');
    });
});
