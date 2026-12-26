import { getObjectId } from '@automerge/automerge';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    resolveEligibleDeviceWriteTarget,
    sanitizeTrackSnapshot,
    type Track,
    trackStore,
} from '#/modules/Arrangement/stores';
import {
    clampDeviceParameterValue,
    createTrack,
    getArrangementHandlers,
    persistDevicePatch,
    setArrangementEventBus,
} from '#/modules/Arrangement/useCases';
import { readAudioEngine } from '#/modules/AudioEngine/useCases';
import { leaveSession } from '#/modules/Collaboration/useCases';
import {
    clearHandlerRegistry,
    macroStore,
    registerHandlerMap,
    undoHistoryStore,
    undoStore,
} from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeUserAppAction,
    executeAppActionBatch,
    getMacroHandlers,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    startMacroRecording,
    stopMacroRecording,
    undo,
} from '#/modules/Command/useCases';
import { actionHistoryStore, agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    clearActionHistory,
    createCrdtDoc,
    exportSdawFile,
    getCrdtDoc,
    mutateCrdtDoc,
    markActionHistoryEntryReverted,
    recordActionHistoryEntry,
    prepareExternalProjectDocument,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    transactSnapshot,
} from '#/modules/CrdtDocument/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import {
    loadProject,
    newProject,
    runProjectLoadTransaction,
    setProjectIdentityTransitionDependencies,
} from '#/modules/Project/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

import { DEFAULT_PATCH, type FermenterPatch } from '../../../models/FermenterPatch';
import {
    cloneFermenterPatch,
    fromFermenterDeviceState,
    toFermenterDeviceState,
    readFermenterPatchFromProjectDevice,
} from '../../../models/FermenterPatchState';
import { fermenterStore, getFermenterState, loadFermenterPatch } from '../../../stores/fermenterStore';
import { applyFermenterMacroMapping } from '../../../useCases/applyFermenterMacroMapping';
import { commitFermenterPatch } from '../../../useCases/commitFermenterPatch';
import { commitFermenterPatchFrame } from '../../../useCases/commitFermenterPatchFrame';
import { setFermenterDependencies } from '../../../useCases/fermenterDependencies';
import { fermenterPatchBatcher } from '../../../useCases/fermenterParamBridge/fermenterParamBatcher';
import { loadFermenterPatchWithAudio } from '../../../useCases/fermenterParamBridge/loadFermenterPatchWithAudio';
import { mapFermenterPatchToDspPatch } from '../../../useCases/fermenterParamBridge/mapFermenterPatchToDspPatch';
import { setFermenterParamWithAudio } from '../../../useCases/fermenterParamBridge/setFermenterParamWithAudio';
import { resolveFermenterPresetPatch } from '../../../useCases/fermenterPatchOperations';
import { FERMENTER_PRESETS } from '../../../useCases/fermenterQueries/helpers';
import { getFermenterHandlers } from '../../../useCases/getFermenterHandlers';
import { hydrateFermenterFromProject } from '../../../useCases/hydrateFermenterFromProject';
import { prepareFermenterPatchWrite } from '../../../useCases/prepareFermenterPatchWrite';
import { applyMorphedPatch } from '../../../useCases/presetMorph/applyMorphedPatch';
import { readFermenterPatchOwner } from '../../../useCases/readFermenterPatchOwner';
import { selectFermenterFilterChoice } from '../../../useCases/selectFermenterFilterChoice';
import { selectFermenterOscillatorEngine } from '../../../useCases/selectFermenterOscillatorEngine';
import { FermenterPanel } from '../FermenterPanel';

beforeEach(() => {
    fillCommandRegisteredPorts();
    // jsdom has no scrolling; opening the preset list scrolls it into view.
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
});

const audio = vi.hoisted(() => ({
    updateDeviceParam: vi.fn<(trackId: string, deviceId: string, paramId: string, value: number) => void>(),
    updateDevicePatch: vi.fn<(trackId: string, deviceId: string, patch: Record<string, unknown>) => void>(),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam: audio.updateDeviceParam,
    updateDevicePatch: audio.updateDevicePatch,
    initializeTrackStripFromSnapshot: () => ({ acceptance: 'accepted', application: 'applied' }),
    mirrorDeviceChainDelta: async () => undefined,
    removeTrackStrip: () => undefined,
    rearmCommittedTrackInputMonitoring: async () => undefined,
}));

const DEVICE_ID = 'fermenter-audition';
const OTHER_DEVICE_ID = 'fermenter-other';
const TRACK_ID = 'fermenter-audition-track';

function projectedTrack(): Track {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === TRACK_ID);
    if (!track) {
        throw new Error('Expected the Fermenter track projection');
    }
    return track;
}

function rawDevice(deviceId = DEVICE_ID) {
    const document = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root');
    const device = document?.tracks.tracks
        .find((track) => track.id === TRACK_ID)
        ?.devices.find((candidate) => candidate.id === deviceId);
    if (!device) {
        throw new Error('Expected the committed Fermenter device');
    }
    return device;
}

function committedPatch(deviceId = DEVICE_ID): FermenterPatch {
    const patch = fromFermenterDeviceState(rawDevice(deviceId).deviceState);
    if (!patch) {
        throw new Error('Expected a committed whole Fermenter patch');
    }
    return patch;
}

function depth(): number {
    return undoStore.value?.past.length ?? 0;
}

function renderPanel(deviceId = DEVICE_ID): void {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
        <QueryClientProvider client={client}>
            <FermenterPanel deviceId={deviceId} />
        </QueryClientProvider>
    );
}

function openPresets(): void {
    fireEvent.click(screen.getByRole('button', { name: 'Presets' }));
}

function replaceTrack(track: Track): void {
    trackStore.set({ tracks: [track], selectedTrackId: TRACK_ID, ghostClips: [] });
}

async function activateProject(): Promise<void> {
    const transition = runProjectLoadTransaction();
    expect(await transition.prepare()).toBe(true);
    expect(transition.activate()).toBe(true);
}

async function holdSnapshot() {
    const entered = Promise.withResolvers<object>();
    const release = Promise.withResolvers<void>();
    const snapshot = transactSnapshot(async (transaction) => {
        entered.resolve(transaction);
        await release.promise;
    });
    const transaction = await entered.promise;
    return {
        change(callback: () => void) {
            const write = runWithAutomergeStorageTransaction(transaction, callback);
            if (write.status === 'threw') {
                throw write.error;
            }
            write.commit();
        },
        async finish() {
            release.resolve();
            await snapshot;
        },
    };
}

function patchNamed(name: string, filterCutoff: number): FermenterPatch {
    const patch = cloneFermenterPatch({ ...DEFAULT_PATCH, name, filterCutoff });
    patch.macros = [0.11, 0.22, 0.33, 0.44, 0.55, 0.66, 0.77, 0.88];
    patch.macroMappings![0]!.targets[0]!.center = filterCutoff + 123;
    patch.macroMappings![3]!.targets[1]!.depth = 0.41;
    return patch;
}

async function commit(patch: FermenterPatch, label = 'Audition preset'): Promise<boolean> {
    let result = false;
    await act(async () => {
        result = await commitFermenterPatch({ deviceId: DEVICE_ID, patch, label });
    });
    return result;
}

describe('Fermenter whole-patch auditioning through Command', () => {
    let notices: NotifyPayload[];
    let initialPatch: FermenterPatch;
    let otherPatch: FermenterPatch;

    beforeEach(async () => {
        fillAudioEngineToken();
        notices = [];
        const bus = createEventBus<{
            'ui.notify': NotifyPayload;
            'ui.confirm': ConfirmPayload;
            'ui.prompt': PromptPayload;
        }>();
        bus.on('ui.notify', (notice) => {
            notices.push(notice);
        });
        setNotificationEventBus(bus);
        setArrangementEventBus({ emit: async () => undefined });
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: leaveSession });
        await activateProject();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('Fermenter patch audition integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getFermenterHandlers());
        registerHandlerMap(getMacroHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: recordActionHistoryEntry,
            markReverted: markActionHistoryEntryReverted,
            clear: clearActionHistory,
        });
        actionHistoryStore.set({ entries: [] });
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        projectStore.set({ ...defaultProjectStoreState, createdAt: 100, updatedAt: 100, loading: false });
        initialPatch = patchNamed('Original', 600);
        otherPatch = patchNamed('Other instance', 2400);
        trackStore.set({
            tracks: [
                {
                    ...createTrack({ id: TRACK_ID, name: 'Fermenter', kind: 'midi' }),
                    devices: [
                        {
                            id: DEVICE_ID,
                            type: 'fermenter',
                            name: 'Fermenter',
                            bypassed: false,
                            parameterValues: { filterCutoff: 600 },
                            deviceState: toFermenterDeviceState(initialPatch),
                        },
                        {
                            id: OTHER_DEVICE_ID,
                            type: 'fermenter',
                            name: 'Fermenter',
                            bypassed: false,
                            parameterValues: { filterCutoff: 2400 },
                            deviceState: toFermenterDeviceState(otherPatch),
                        },
                    ],
                },
            ],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        fermenterStore.set({});
        setFermenterDependencies({
            clampDeviceParameterValue,
            persistDevicePatch,
            updateDeviceParam: audio.updateDeviceParam,
            updateDevicePatch: audio.updateDevicePatch,
            resolveEligibleDeviceWriteTarget,
            getAllTracks: () => trackStore.value?.tracks ?? [],
        });
        transportStore.set({ ...defaultTransportState, isPlaying: true, playheadPosition: 17 });
        flushAutomergeStorageWrites();
        audio.updateDeviceParam.mockClear();
        audio.updateDevicePatch.mockClear();
    });

    afterEach(() => {
        cleanup();
        // A case that failed with frames held must not leave its write waiting for the next one.
        fermenterPatchBatcher.cancel(DEVICE_ID);
        vi.restoreAllMocks();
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

    async function modifiedAudition(): Promise<FermenterPatch> {
        renderPanel();
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(initialPatch));
        openPresets();
        fireEvent.click(screen.getByRole('button', { name: /^Superloaf$/ }));
        await waitFor(() => expect(depth()).toBe(1));
        const previousMacro = getFermenterState(DEVICE_ID).patch.macros[0];
        const callbacks: FrameRequestCallback[] = [];
        const raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
            callbacks.push(callback);
            return callbacks.length;
        });
        fireEvent.keyDown(screen.getByRole('slider', { name: /^Brightness$/ }), { key: 'ArrowUp' });
        const edited = cloneFermenterPatch(getFermenterState(DEVICE_ID).patch);
        expect(edited.macros[0]).not.toBe(previousMacro);
        act(() => callbacks[0]!(0));
        await waitFor(() => expect(committedPatch()).toEqual(edited));
        raf.mockRestore();
        expect(screen.getByText('Modified')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Show patch A' })).not.toHaveAttribute('aria-disabled');
        expect(screen.getByRole('button', { name: 'Show patch A' })).toBeEnabled();
        return edited;
    }

    async function uneditedAudition(): Promise<FermenterPatch> {
        renderPanel();
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(initialPatch));
        openPresets();
        fireEvent.click(screen.getByRole('button', { name: /^Superloaf$/ }));
        await waitFor(() => expect(depth()).toBe(1));
        const auditioned = cloneFermenterPatch(getFermenterState(DEVICE_ID).patch);
        expect(committedPatch()).toEqual(auditioned);
        expect(screen.getByRole('button', { name: 'Show patch A' })).not.toHaveAttribute('aria-disabled');
        expect(screen.getByRole('button', { name: 'Show patch A' })).toBeEnabled();
        expect(screen.queryByText('Modified')).toBeNull();
        return auditioned;
    }

    function macroPad(): HTMLElement {
        const pad = screen.getByRole('group', { name: 'Motion and Bright pad' });
        vi.spyOn(pad, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 100));
        return pad;
    }

    it('writes both pad axes from one diagonal drag and adds no undo entry', async () => {
        renderPanel();
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(initialPatch));
        const pad = macroPad();

        fireEvent.pointerDown(pad, { clientX: 20, clientY: 30, pointerId: 1 });
        fireEvent.pointerMove(pad, { clientX: 80, clientY: 10, pointerId: 1 });
        await act(async () => {
            fireEvent.pointerUp(pad, { clientX: 80, clientY: 10, pointerId: 1 });
        });
        // Said at the release, and gone a second later.
        expect(pad.querySelector('[aria-live="polite"]')!.textContent).toBe('Bright 80%, Motion 90%');
        await waitFor(() => expect(committedPatch().macros[1]).toBe(0.9));
        expect(committedPatch().macros.slice(0, 2)).toEqual([0.8, 0.9]);
        expect(undoStore.value).toMatchObject({ past: [], future: [] });
        expect(pad.querySelector('span.sr-only:not([aria-live])')!.textContent).toBe('Bright 80%, Motion 90%');
    });

    it('keeps A/B and Modified after a paired macro pad drag writes one whole patch', async () => {
        const auditioned = await uneditedAudition();
        const expected = applyFermenterMacroMapping({
            patch: applyFermenterMacroMapping({ patch: auditioned, index: 0, value: 0.8 }),
            index: 1,
            value: 0.9,
        });
        const pad = macroPad();

        fireEvent.pointerDown(pad, { clientX: 20, clientY: 30, pointerId: 1 });
        expect(committedPatch()).toEqual(auditioned);
        expect(getFermenterState(DEVICE_ID).patch).toEqual(auditioned);
        expect(screen.getByRole('slider', { name: /^Brightness$/ })).toHaveAttribute('aria-valuenow', '0.2');
        expect(screen.getByRole('slider', { name: /^Motion$/ })).toHaveAttribute('aria-valuenow', '0.7');
        await act(async () => {
            fireEvent.pointerUp(pad, { clientX: 80, clientY: 10, pointerId: 1 });
        });

        await waitFor(() => expect(committedPatch()).toEqual(expected));
        expect(screen.getByRole('slider', { name: /^Brightness$/ })).toHaveAttribute('aria-valuenow', '0.8');
        expect(screen.getByRole('slider', { name: /^Motion$/ })).toHaveAttribute('aria-valuenow', '0.9');
        expect(depth()).toBe(1);
        expect(screen.getByText('Modified')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Show patch A' })).not.toHaveAttribute('aria-disabled', 'true');
        expect(screen.getByRole('button', { name: 'Show patch A' })).toBeEnabled();
    });

    it('reports a failed pad release once and accepts the next drag', async () => {
        renderPanel();
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(initialPatch));
        const pad = macroPad();
        const readout = pad.querySelector('span.sr-only:not([aria-live])')!;
        const startingSentence = readout.textContent;
        fireEvent.pointerDown(pad, { clientX: 20, clientY: 30, pointerId: 1 });
        vi.spyOn(trackStore, 'set').mockImplementationOnce(() => {
            throw new Error('Release refused');
        });
        await act(async () => {
            fireEvent.pointerUp(pad, { clientX: 20, clientY: 30, pointerId: 1 });
        });
        await waitFor(() => expect(notices).toHaveLength(1));
        expect(committedPatch()).toEqual(initialPatch);
        expect(depth()).toBe(0);
        expect(screen.getByRole('slider', { name: /^Brightness$/ })).toHaveAttribute('aria-valuenow', '0.11');
        expect(screen.getByRole('slider', { name: /^Motion$/ })).toHaveAttribute('aria-valuenow', '0.22');
        expect(pad.querySelector('[data-pad-puck]')).toHaveStyle({ left: '11%', top: '78%' });
        expect(audio.updateDevicePatch.mock.lastCall?.[2]).toEqual(
            mapFermenterPatchToDspPatch({ patch: initialPatch })
        );
        expect(startingSentence).not.toBe('');
        expect(readout.textContent).toBe(startingSentence);
        // A release the project refused is not spoken: the pad never reached its values.
        expect(pad.querySelector('[aria-live="polite"]')!.textContent).toBe('');

        fireEvent.pointerDown(pad, { clientX: 80, clientY: 10, pointerId: 2 });
        await act(async () => {
            fireEvent.pointerUp(pad, { clientX: 80, clientY: 10, pointerId: 2 });
        });
        await waitFor(() => expect(committedPatch().macros.slice(0, 2)).toEqual([0.8, 0.9]));
        expect(notices).toHaveLength(1);
    });

    /** Stops animation frames, so a released write stays unwritten until the test runs them. */
    function holdFrames() {
        const held = new Map<number, FrameRequestCallback>();
        let lastId = 0;
        const realFrame = globalThis.requestAnimationFrame.bind(globalThis);
        vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
            lastId += 1;
            held.set(lastId, callback);
            return lastId;
        });
        vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((id) => {
            held.delete(id);
        });
        async function run(ids: number[]): Promise<void> {
            const due = ids.map((id) => held.get(id)!);
            for (const id of ids) {
                held.delete(id);
            }
            await act(async () => {
                for (const callback of due) {
                    callback(0);
                }
                // Several callers prove that nothing more is written, so there is no one outcome to wait for.
                await new Promise<void>((resolve) => realFrame(() => setTimeout(resolve, 20)));
            });
        }
        return Object.assign(() => run([...held.keys()]), {
            /** Runs only the frame asked for last, leaving an earlier write held. */
            newest: () => run([...held.keys()].slice(-1)),
        });
    }

    function at(clientX: number, clientY: number, pointerId: number) {
        return { clientX, clientY, pointerId };
    }

    function withPair(patch: FermenterPatch, x: number, y: number): FermenterPatch {
        return applyFermenterMacroMapping({
            patch: applyFermenterMacroMapping({ patch, index: 0, value: x }),
            index: 1,
            value: y,
        });
    }

    function expectShown(pad: HTMLElement, x: number, y: number): void {
        expect(screen.getByRole('slider', { name: /^Brightness$/ })).toHaveAttribute('aria-valuenow', String(x));
        expect(screen.getByRole('slider', { name: /^Motion$/ })).toHaveAttribute('aria-valuenow', String(y));
        expect(pad.querySelector('[data-pad-puck]')).toHaveStyle({
            left: `${Math.round(x * 100)}%`,
            top: `${Math.round((1 - y) * 100)}%`,
        });
    }

    function expectHeard(patch: FermenterPatch): void {
        expect(audio.updateDevicePatch.mock.lastCall?.[2]).toEqual(mapFermenterPatchToDspPatch({ patch }));
    }

    /** Releases one drag at Brightness 0, Motion 1 and presses the next before that write lands. */
    async function pressBeforeTheWriteLands() {
        renderPanel();
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(initialPatch));
        const pad = macroPad();
        const runFrames = holdFrames();
        const handOffs = vi.spyOn(fermenterPatchBatcher, 'schedule');
        const projectWrites = vi.spyOn(trackStore, 'set');

        fireEvent.pointerDown(pad, at(0, 0, 1));
        fireEvent.pointerUp(pad, at(0, 0, 1));
        const released = cloneFermenterPatch(getFermenterState(DEVICE_ID).patch);
        fireEvent.pointerDown(pad, at(60, 40, 2));
        expect(committedPatch()).toEqual(initialPatch);

        return { pad, runFrames, handOffs, projectWrites, released };
    }

    it('writes a drag pressed before the last write landed, moved and released after it', async () => {
        const { pad, runFrames, handOffs, projectWrites, released } = await pressBeforeTheWriteLands();
        expectShown(pad, 0.6, 0.6);

        await runFrames();
        expect(committedPatch()).toEqual(released);
        expectShown(pad, 0.6, 0.6);
        // Held still: the write's arrival has just sent the released values to the engine.
        await runFrames();
        expectHeard(withPair(released, 0.6, 0.6));

        fireEvent.pointerMove(pad, at(80, 10, 2));
        await runFrames();
        expectShown(pad, 0.8, 0.9);
        expectHeard(withPair(released, 0.8, 0.9));
        fireEvent.pointerUp(pad, at(80, 10, 2));
        await runFrames();

        expect(committedPatch()).toEqual(withPair(released, 0.8, 0.9));
        expectShown(pad, 0.8, 0.9);
        expectHeard(withPair(released, 0.8, 0.9));
        expect(handOffs).toHaveBeenCalledTimes(2);
        expect(projectWrites).toHaveBeenCalledTimes(2);
        expect(notices).toEqual([]);
        expect(depth()).toBe(0);
    });

    it('writes a drag released without another move after the last write landed', async () => {
        const { pad, runFrames, released } = await pressBeforeTheWriteLands();
        await runFrames();

        fireEvent.pointerUp(pad, at(60, 40, 2));
        await runFrames();

        expect(committedPatch()).toEqual(withPair(released, 0.6, 0.6));
        expectShown(pad, 0.6, 0.6);
        expectHeard(withPair(released, 0.6, 0.6));
    });

    it('ends a drag when the project goes back to the old values after the last write landed', async () => {
        const { pad, runFrames, handOffs } = await pressBeforeTheWriteLands();
        await runFrames();
        fireEvent.pointerMove(pad, at(80, 10, 2));
        expectShown(pad, 0.8, 0.9);

        expect(await commit(initialPatch, 'Outside change')).toBe(true);
        fireEvent.pointerMove(pad, at(70, 20, 2));
        fireEvent.pointerUp(pad, at(70, 20, 2));
        await runFrames();

        expect(committedPatch()).toEqual(initialPatch);
        expectShown(pad, 0.11, 0.22);
        expectHeard(initialPatch);
        expect(handOffs).toHaveBeenCalledTimes(1);
    });

    it('ends a held drag when its track is moved, and gives the engine the project patch', async () => {
        // Two neighbours, so that the moved track is the one the document rewrites.
        const neighbours = ['first', 'second'].map((id) => createTrack({ id, name: id, kind: 'midi' }));
        trackStore.set({ tracks: [projectedTrack(), ...neighbours], selectedTrackId: TRACK_ID, ghostClips: [] });
        flushAutomergeStorageWrites();
        renderPanel();
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(initialPatch));
        const pad = macroPad();
        const runFrames = holdFrames();
        const handOffs = vi.spyOn(fermenterPatchBatcher, 'schedule');
        fireEvent.pointerDown(pad, at(60, 40, 1));
        await runFrames();
        expectHeard(withPair(initialPatch, 0.6, 0.6));

        await act(() => executeUserAppAction({ type: 'reorderTrack', payload: { trackId: TRACK_ID, newIndex: 2 } }));
        expect(trackStore.value?.tracks.map((track) => track.id)).toEqual(['first', 'second', TRACK_ID]);
        // The panel may draw the pad anew after the move, so the pointer goes on over the one on screen.
        const shown = macroPad();
        fireEvent.pointerMove(shown, at(80, 10, 1));
        fireEvent.pointerUp(shown, at(80, 10, 1));
        await runFrames();

        expect(committedPatch()).toEqual(initialPatch);
        expectShown(shown, 0.11, 0.22);
        expectHeard(initialPatch);
        expect(handOffs).not.toHaveBeenCalled();
        expect(notices).toEqual([]);
    });

    it('ends the held drag and reports once when the last write is refused', async () => {
        const { pad, runFrames, handOffs, projectWrites } = await pressBeforeTheWriteLands();
        projectWrites.mockImplementationOnce(() => {
            throw new Error('Release refused');
        });

        await runFrames();
        await waitFor(() => expect(notices).toHaveLength(1));
        fireEvent.pointerMove(pad, at(80, 10, 2));
        fireEvent.pointerUp(pad, at(80, 10, 2));
        await runFrames();

        expect(committedPatch()).toEqual(initialPatch);
        expectShown(pad, 0.11, 0.22);
        expectHeard(initialPatch);
        expect(handOffs).toHaveBeenCalledTimes(1);
        expect(notices).toHaveLength(1);
    });

    it.each(['before', 'after'] as const)(
        'writes nothing for a drag put back where it started %s the last write landed',
        async (landing) => {
            const { pad, runFrames, handOffs, released } = await pressBeforeTheWriteLands();
            if (landing === 'after') {
                await runFrames();
                fireEvent.pointerMove(pad, at(80, 10, 2));
                await runFrames();
            } else {
                await runFrames.newest();
            }
            expectHeard(withPair(released, landing === 'after' ? 0.8 : 0.6, landing === 'after' ? 0.9 : 0.6));

            fireEvent.pointerMove(pad, at(0, 0, 2));
            fireEvent.pointerUp(pad, at(0, 0, 2));

            expectShown(pad, 0, 1);
            expectHeard(released);
            await runFrames();
            expect(committedPatch()).toEqual(released);
            expectHeard(released);
            expect(handOffs).toHaveBeenCalledTimes(1);
        }
    );

    it.each([1, 5, 6.9])('changes nothing for a press and release %spx off the pad dot', async (distance) => {
        renderPanel();
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(initialPatch));
        const pad = macroPad();
        // Brightness 0.11 and Motion 0.22 put the dot at (11, 78) on a 100px square.
        const press = { clientX: 11 + distance, clientY: 78, pointerId: 1 };
        audio.updateDevicePatch.mockClear();

        fireEvent.pointerDown(pad, press);
        await act(async () => {
            fireEvent.pointerUp(pad, press);
        });

        expect(committedPatch()).toEqual(initialPatch);
        expect(depth()).toBe(0);
        const original = mapFermenterPatchToDspPatch({ patch: initialPatch });
        for (const [, , sent] of audio.updateDevicePatch.mock.calls) {
            expect(sent).toEqual(original);
        }
    });

    it('labels Motion top left and Bright bottom right, and names the knobs that set them', async () => {
        renderPanel();
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(initialPatch));
        const pad = macroPad();

        expect(within(pad).getByText('Motion')).toHaveClass('top-[7px]', 'left-2.5');
        expect(within(pad).getByText('Bright')).toHaveClass('right-2.5', 'bottom-[7px]');
        expect(pad).toHaveAccessibleDescription(
            'Pointer control. The Brightness and Motion knobs set the same values.'
        );
    });

    it('shows a knob edit made during a pad drag at once and keeps it over the release', async () => {
        renderPanel();
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(initialPatch));
        const pad = macroPad();
        const knob = (name: RegExp) => screen.getByRole('slider', { name });
        const callbacks: FrameRequestCallback[] = [];
        const raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
            callbacks.push(callback);
            return callbacks.length;
        });
        fireEvent.pointerDown(pad, { clientX: 80, clientY: 10, pointerId: 1 });
        expect(knob(/^Motion$/)).toHaveAttribute('aria-valuenow', '0.9');

        fireEvent.keyDown(knob(/^Brightness$/), { key: 'Home' });

        expect(knob(/^Brightness$/)).toHaveAttribute('aria-valuenow', '0');
        expect(knob(/^Motion$/)).toHaveAttribute('aria-valuenow', '0.22');
        act(() => {
            for (const callback of callbacks) {
                callback(0);
            }
        });
        raf.mockRestore();
        await act(async () => {
            fireEvent.pointerUp(pad, { clientX: 80, clientY: 10, pointerId: 1 });
        });
        await waitFor(() => expect(committedPatch().macros.slice(0, 2)).toEqual([0, 0.22]));
        expect(depth()).toBe(0);
    });

    it('cancels a pad drag on Escape without an undo step, restoring knobs and engine', async () => {
        renderPanel();
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(initialPatch));
        const pad = macroPad();
        const knob = (name: RegExp) => screen.getByRole('slider', { name });
        const callbacks: FrameRequestCallback[] = [];
        const raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
            callbacks.push(callback);
            return callbacks.length;
        });
        fireEvent.pointerDown(pad, { clientX: 20, clientY: 30, pointerId: 1 });
        fireEvent.pointerMove(pad, { clientX: 80, clientY: 10, pointerId: 1 });
        act(() => {
            for (const callback of callbacks) {
                callback(0);
            }
        });
        raf.mockRestore();
        expect(audio.updateDevicePatch).toHaveBeenCalled();

        fireEvent.keyDown(pad, { key: 'Escape' });

        const original = mapFermenterPatchToDspPatch({ patch: initialPatch });
        expect(audio.updateDevicePatch.mock.lastCall?.[2]).toEqual(original);
        expect(knob(/^Brightness$/)).toHaveAttribute('aria-valuenow', '0.11');
        expect(knob(/^Motion$/)).toHaveAttribute('aria-valuenow', '0.22');
        await act(async () => {
            fireEvent.pointerUp(pad, { clientX: 80, clientY: 10, pointerId: 1 });
        });
        expect(committedPatch()).toEqual(initialPatch);
        expect(depth()).toBe(0);

        fireEvent.pointerDown(pad, { clientX: 80, clientY: 10, pointerId: 2 });
        await act(async () => {
            fireEvent.pointerUp(pad, { clientX: 80, clientY: 10, pointerId: 2 });
        });
        await waitFor(() => expect(committedPatch().macros.slice(0, 2)).toEqual([0.8, 0.9]));
        expect(depth()).toBe(0);
    });

    /** Drags the pad to Brightness 0 and Motion 1, which the two knobs reach with Home and End. */
    async function dragPadToCorner(): Promise<void> {
        const pad = macroPad();
        fireEvent.pointerDown(pad, { clientX: 20, clientY: 30, pointerId: 1 });
        fireEvent.pointerMove(pad, { clientX: 0, clientY: 0, pointerId: 1 });
        await act(async () => {
            fireEvent.pointerUp(pad, { clientX: 0, clientY: 0, pointerId: 1 });
        });
        await waitFor(() => expect(committedPatch().macros.slice(0, 2)).toEqual([0, 1]));
    }

    async function turnKnobsToCorner(): Promise<void> {
        fireEvent.keyDown(screen.getByRole('slider', { name: /^Brightness$/ }), { key: 'Home' });
        await waitFor(() => expect(committedPatch().macros[0]).toBe(0));
        fireEvent.keyDown(screen.getByRole('slider', { name: /^Motion$/ }), { key: 'End' });
        await waitFor(() => expect(committedPatch().macros[1]).toBe(1));
    }

    function historyLabels() {
        return {
            past: undoStore.value?.past.map((entry) => entry.label),
            future: undoStore.value?.future.map((entry) => entry.label),
        };
    }

    async function loadPresetEdit(): Promise<void> {
        openPresets();
        fireEvent.click(screen.getByRole('button', { name: /^Superloaf$/ }));
        await waitFor(() => expect(depth()).toBe(1));
    }

    async function chooseEngineEdit(): Promise<void> {
        await act(() => selectFermenterOscillatorEngine(DEVICE_ID, 2));
        expect(depth()).toBe(1);
    }

    it.each([
        ['a preset', loadPresetEdit],
        ['an Engine choice', chooseEngineEdit],
    ])('leaves Undo after %s the same whether the pad or the knobs moved the macros', async (_edit, edit) => {
        const starting = trackStore.value!;

        async function undoAfter(move: () => Promise<void>) {
            renderPanel();
            await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(initialPatch));
            await edit();
            await move();
            await act(() => undo());
            const outcome = {
                committed: committedPatch(),
                shown: getFermenterState(DEVICE_ID).patch,
                engine: projectedTrack().devices[0]?.parameterValues.oscEngine,
                notices: notices.map((notice) => notice.message),
                history: historyLabels(),
            };

            // Back to the untouched project for the other way of moving the macros.
            cleanup();
            trackStore.set(starting);
            flushAutomergeStorageWrites();
            clearUndoHistory();
            fermenterStore.set({});
            notices.length = 0;
            return outcome;
        }

        const afterKnobs = await undoAfter(turnKnobsToCorner);
        const afterPad = await undoAfter(dragPadToCorner);

        expect(afterPad).toEqual(afterKnobs);
    });

    it.each([
        ['the pad', releasePadAtCorner],
        ['a knob', pressBrightnessHome],
    ])('keeps the write of %s when the panel closes right after it', async (_control, write) => {
        renderPanel();
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(initialPatch));

        await write();
        cleanup();

        await waitFor(() => expect(committedPatch().macros[0]).toBe(0));
        expect(committedPatch(OTHER_DEVICE_ID)).toEqual(otherPatch);
    });

    it.each([
        ['the pad', releasePadAtCorner],
        ['a knob', pressBrightnessHome],
    ])('leaves a device replaced right after %s writes as it was put there', async (_control, write) => {
        renderPanel();
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(initialPatch));
        const replacement = patchNamed('Replacement', 3000);

        await write();
        const track = projectedTrack();
        replaceTrack({
            ...track,
            devices: track.devices.map((device) => {
                if (device.id !== DEVICE_ID) {
                    return device;
                }
                return { ...device, deviceState: toFermenterDeviceState(replacement) };
            }),
        });
        flushAutomergeStorageWrites();
        await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve, 50))));

        expect(committedPatch()).toEqual(replacement);
        expect(committedPatch(OTHER_DEVICE_ID)).toEqual(otherPatch);
        expect(depth()).toBe(0);
    });

    async function releasePadAtCorner(): Promise<void> {
        const pad = macroPad();
        fireEvent.pointerDown(pad, { clientX: 0, clientY: 0, pointerId: 1 });
        await act(async () => {
            fireEvent.pointerUp(pad, { clientX: 0, clientY: 0, pointerId: 1 });
        });
    }

    async function pressBrightnessHome(): Promise<void> {
        fireEvent.keyDown(screen.getByRole('slider', { name: /^Brightness$/ }), { key: 'Home' });
    }

    it('replays a mounted waveform choice as one owning edit', async () => {
        const original = toFermenterDeviceState(initialPatch);
        const originalChunk = { ...original, data: { ...original.data, metadata: { source: 'fixture' } } };
        const changed = toFermenterDeviceState({ ...initialPatch, oscWaveform: 0 });
        const changedChunk = { ...changed, data: { ...changed.data, metadata: { source: 'fixture' } } };
        const track = projectedTrack();
        replaceTrack({
            ...track,
            devices: track.devices.map((device) =>
                device.id === DEVICE_ID ? { ...device, deviceState: originalChunk } : device
            ),
        });
        flushAutomergeStorageWrites();
        await act(() => executeUserAppAction({ type: 'renameTrack', payload: { trackId: TRACK_ID, name: 'Lead' } }));
        renderPanel();
        fireEvent.click(screen.getByRole('tab', { name: 'Oscillator' }));
        expect(screen.getByRole('button', { name: 'Saw' })).toHaveAttribute('aria-pressed', 'true');
        fireEvent.click(screen.getByRole('button', { name: 'Sine' }));
        await waitFor(() => expect(depth()).toBe(2));
        expect(rawDevice().parameterValues.oscWaveform).toBe(0);
        expect(rawDevice().deviceState).toEqual(changedChunk);
        expect(committedPatch().oscWaveform).toBe(0);
        expect(getFermenterState(DEVICE_ID).patch.oscWaveform).toBe(0);
        expect(audio.updateDevicePatch).toHaveBeenLastCalledWith(
            TRACK_ID,
            DEVICE_ID,
            expect.objectContaining({ osc_waveform: 0 })
        );
        audio.updateDevicePatch.mockClear();
        await act(() => undo());
        expect(Object.hasOwn(rawDevice().parameterValues, 'oscWaveform')).toBe(false);
        expect(rawDevice().deviceState).toEqual(originalChunk);
        expect(committedPatch()).toEqual(initialPatch);
        expect(audio.updateDevicePatch).toHaveBeenCalledOnce();
        expect(audio.updateDevicePatch).toHaveBeenLastCalledWith(
            TRACK_ID,
            DEVICE_ID,
            expect.objectContaining({ osc_waveform: 1 })
        );
        expect(screen.getByRole('button', { name: 'Saw' })).toHaveAttribute('aria-pressed', 'true');
        expect(depth()).toBe(1);
        expect(projectedTrack().name).toBe('Lead');
        audio.updateDevicePatch.mockClear();
        await act(() => redo());
        expect(rawDevice().parameterValues.oscWaveform).toBe(0);
        expect(rawDevice().deviceState).toEqual(changedChunk);
        expect(committedPatch().oscWaveform).toBe(0);
        expect(audio.updateDevicePatch).toHaveBeenCalledOnce();
        expect(audio.updateDevicePatch).toHaveBeenLastCalledWith(
            TRACK_ID,
            DEVICE_ID,
            expect.objectContaining({ osc_waveform: 0 })
        );
        expect(screen.getByRole('button', { name: 'Sine' })).toHaveAttribute('aria-pressed', 'true');
        expect(committedPatch(OTHER_DEVICE_ID)).toEqual(otherPatch);
    });

    it.each([false, true])('supersedes a prior continuous frame already submitted=%s', async (submitted) => {
        renderPanel();
        fireEvent.click(screen.getByRole('tab', { name: 'Oscillator' }));
        let frame: FrameRequestCallback | undefined;
        const raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementationOnce((callback) => {
            frame = callback;
            return 12345;
        });
        act(() => setFermenterParamWithAudio(DEVICE_ID, 'filterCutoff', 1200));
        raf.mockRestore();
        expect(frame).toBeDefined();
        const hold = submitted ? await holdSnapshot() : null;
        if (submitted) {
            act(() => frame!(0));
        }
        fireEvent.click(screen.getByRole('button', { name: 'Sine' }));
        if (hold) {
            await act(() => hold.finish());
        }
        await waitFor(() => expect(depth()).toBe(1));
        if (!submitted) {
            act(() => frame!(0));
        }
        expect(committedPatch().oscWaveform).toBe(0);
        expect(committedPatch().filterCutoff).toBe(1200);
        await act(() => undo());
        expect(committedPatch().oscWaveform).toBe(1);
        expect(committedPatch().filterCutoff).toBe(1200);
        expect(getFermenterState(DEVICE_ID).patch.filterCutoff).toBe(1200);
        await act(() => redo());
        expect(committedPatch().oscWaveform).toBe(0);
        expect(committedPatch().filterCutoff).toBe(1200);
    });

    it('restores absent waveform and patch chunk after the first choice', async () => {
        const track = projectedTrack();
        replaceTrack({
            ...track,
            devices: track.devices.map((device) => {
                if (device.id !== DEVICE_ID) {
                    return device;
                }
                const { deviceState, ...withoutState } = device;
                void deviceState;
                return withoutState;
            }),
        });
        flushAutomergeStorageWrites();
        renderPanel();
        fireEvent.click(screen.getByRole('tab', { name: 'Oscillator' }));
        fireEvent.click(screen.getByRole('button', { name: 'Sine' }));
        await waitFor(() => expect(depth()).toBe(1));
        await act(() => undo());
        expect(Object.hasOwn(rawDevice(), 'deviceState')).toBe(false);
        expect(Object.hasOwn(rawDevice().parameterValues, 'oscWaveform')).toBe(false);
        expect(projectedTrack().devices[0]).toEqual(rawDevice());
        expect(screen.getByRole('button', { name: 'Saw' })).toHaveAttribute('aria-pressed', 'true');
        await act(() => redo());
        expect(committedPatch().oscWaveform).toBe(0);
        expect(rawDevice().parameterValues.oscWaveform).toBe(0);
    });

    async function queueWaveformBeforeOwnerChange(change: () => void): Promise<void> {
        renderPanel();
        fireEvent.click(screen.getByRole('tab', { name: 'Oscillator' }));
        const hold = await holdSnapshot();
        fireEvent.click(screen.getByRole('button', { name: 'Sine' }));
        expect(depth()).toBe(0);
        expect(Object.hasOwn(rawDevice().parameterValues, 'oscWaveform')).toBe(false);
        expect(audio.updateDevicePatch).not.toHaveBeenCalled();
        act(() => hold.change(change));
        await act(() => hold.finish());
        await act(() => executeUserAppAction({ type: 'renameTrack', payload: { trackId: TRACK_ID, name: 'Barrier' } }));
    }

    it('refuses a queued waveform after the track freezes', async () => {
        await queueWaveformBeforeOwnerChange(() => replaceTrack({ ...projectedTrack(), frozen: true }));
        expect(projectedTrack().frozen).toBe(true);
        expect(getCrdtDoc<{ tracks: { tracks: Track[] } }>('root')?.tracks.tracks[0]?.frozen).toBe(true);
        await waitFor(() =>
            expect(screen.getByRole('button', { name: 'Saw' })).toHaveAttribute('aria-pressed', 'true')
        );
        expect(committedPatch()).toEqual(initialPatch);
        expect(Object.hasOwn(rawDevice().parameterValues, 'oscWaveform')).toBe(false);
        expect(depth()).toBe(1);
        expect(audio.updateDevicePatch).not.toHaveBeenCalled();
    });

    it('refuses a queued waveform after the same device ID gets a new raw owner', async () => {
        const ownerBefore = readFermenterPatchOwner(DEVICE_ID);
        expect(ownerBefore).not.toBeNull();
        const before = structuredClone(rawDevice());
        await queueWaveformBeforeOwnerChange(() => {
            mutateCrdtDoc<{ tracks: { tracks: Track[] } }>({
                id: 'root',
                changeFn: (doc) => {
                    const track = doc.tracks.tracks.find((candidate) => candidate.id === TRACK_ID);
                    if (!track) {
                        throw new Error('Expected the target track');
                    }
                    track.devices[0] = structuredClone(before);
                },
            });
            trackStore.hydrate();
        });
        const ownerAfter = readFermenterPatchOwner(DEVICE_ID);
        expect(ownerAfter).not.toBeNull();
        expect(ownerAfter).not.toBe(ownerBefore);
        expect(rawDevice()).toEqual(before);
        expect(projectedTrack().devices[0]).toEqual(before);
        await waitFor(() =>
            expect(screen.getByRole('button', { name: 'Saw' })).toHaveAttribute('aria-pressed', 'true')
        );
        expect(depth()).toBe(1);
        expect(audio.updateDevicePatch).not.toHaveBeenCalled();
    });

    it('refuses a queued waveform after device removal', async () => {
        await queueWaveformBeforeOwnerChange(() => {
            const track = projectedTrack();
            replaceTrack({ ...track, devices: track.devices.slice(1) });
        });
        expect(projectedTrack().devices.map((device) => device.id)).toEqual([OTHER_DEVICE_ID]);
        expect(depth()).toBe(1);
        expect(audio.updateDevicePatch).not.toHaveBeenCalled();
    });

    it('restores an explicit scalar separately from the original chunk', async () => {
        const track = projectedTrack();
        replaceTrack({
            ...track,
            devices: track.devices.map((device) => {
                if (device.id !== DEVICE_ID) {
                    return device;
                }
                return { ...device, parameterValues: { ...device.parameterValues, oscWaveform: 2 } };
            }),
        });
        flushAutomergeStorageWrites();
        renderPanel();
        fireEvent.click(screen.getByRole('tab', { name: 'Oscillator' }));
        fireEvent.click(screen.getByRole('button', { name: 'Sine' }));
        await waitFor(() => expect(depth()).toBe(1));
        await act(() => undo());
        expect(rawDevice().parameterValues.oscWaveform).toBe(2);
        expect(committedPatch()).toEqual(initialPatch);
        expect(screen.getByRole('button', { name: 'Square' })).toHaveAttribute('aria-pressed', 'true');
        await act(() => redo());
        expect(rawDevice().parameterValues.oscWaveform).toBe(0);
        expect(committedPatch().oscWaveform).toBe(0);
    });

    it('preserves the audition session when choosing a waveform', async () => {
        await uneditedAudition();
        fireEvent.click(screen.getByRole('tab', { name: 'Oscillator' }));
        fireEvent.click(screen.getByRole('button', { name: 'Sine' }));
        await waitFor(() => expect(depth()).toBe(2));
        expect(screen.getByRole('button', { name: 'Show patch A' })).not.toHaveAttribute('aria-disabled');
        expect(screen.getByRole('button', { name: 'Show patch A' })).toBeEnabled();
        expect(screen.getByText('Modified')).toBeInTheDocument();
    });

    it('lets the current waveform supersede a queued different choice', async () => {
        renderPanel();
        fireEvent.click(screen.getByRole('tab', { name: 'Oscillator' }));
        const hold = await holdSnapshot();
        fireEvent.click(screen.getByRole('button', { name: 'Sine' }));
        fireEvent.click(screen.getByRole('button', { name: 'Saw' }));
        await act(() => hold.finish());
        await act(() => executeUserAppAction({ type: 'renameTrack', payload: { trackId: TRACK_ID, name: 'Barrier' } }));
        expect(committedPatch()).toEqual(initialPatch);
        expect(depth()).toBe(1);
        expect(audio.updateDevicePatch).not.toHaveBeenCalled();
    });

    it('leaves a pending continuous edit alone when clicking the current waveform', async () => {
        renderPanel();
        fireEvent.click(screen.getByRole('tab', { name: 'Oscillator' }));
        let frame: FrameRequestCallback | undefined;
        const raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementationOnce((callback) => {
            frame = callback;
            return 12345;
        });
        act(() => setFermenterParamWithAudio(DEVICE_ID, 'filterCutoff', 1200));
        raf.mockRestore();
        expect(frame).toBeDefined();
        fireEvent.click(screen.getByRole('button', { name: 'Saw' }));
        act(() => frame!(0));
        await waitFor(() => expect(committedPatch().filterCutoff).toBe(1200));
        expect(depth()).toBe(0);
    });

    it('retains the pre-session edited patch and its Modified reference when returning to A', async () => {
        const preset = resolveFermenterPresetPatch('fermenter-init', []);
        if (!preset) {
            throw new Error('Expected factory preset');
        }
        expect(await commit(preset)).toBe(true);
        fermenterStore.set({});
        renderPanel();
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(preset));
        const callbacks: FrameRequestCallback[] = [];
        const raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
            callbacks.push(callback);
            return callbacks.length;
        });
        fireEvent.keyDown(screen.getByRole('slider', { name: /^Brightness$/ }), { key: 'ArrowUp' });
        const edited = cloneFermenterPatch(getFermenterState(DEVICE_ID).patch);
        expect(edited.macros[0]).not.toBe(preset.macros[0]);
        act(() => callbacks[0]!(0));
        await waitFor(() => expect(committedPatch()).toEqual(edited));
        raf.mockRestore();
        expect(screen.getByText('Modified')).toBeInTheDocument();
        openPresets();
        fireEvent.click(screen.getByRole('button', { name: /^Superloaf$/ }));
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch.name).toContain('Superloaf'));
        fireEvent.click(screen.getByRole('button', { name: 'Show patch A' }));
        await waitFor(() => expect(committedPatch()).toEqual(edited));
        expect(getFermenterState(DEVICE_ID).patch).toEqual(edited);
        expect(screen.getByText('Modified')).toBeInTheDocument();
    });

    it('restores project truth, panel state, runtime, and every nested patch field on undo and redo', async () => {
        const after = patchNamed('Auditioned', 1800);
        const transportBefore = transportStore.value;
        expect(await commit(after)).toBe(true);

        await waitFor(() => {
            expect(committedPatch()).toEqual(after);
            expect(getFermenterState(DEVICE_ID).patch).toEqual(after);
            expect(depth()).toBe(1);
        });
        expect(rawDevice().parameterValues.filterCutoff).toBe(1800);
        expect(audio.updateDevicePatch).toHaveBeenLastCalledWith(
            TRACK_ID,
            DEVICE_ID,
            expect.objectContaining({ cutoff: 1800 })
        );

        await act(() => undo());
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(initialPatch));
        expect(committedPatch()).toEqual(initialPatch);
        expect(rawDevice().parameterValues.filterCutoff).toBe(600);
        expect(depth()).toBe(0);
        expect(audio.updateDevicePatch).toHaveBeenLastCalledWith(
            TRACK_ID,
            DEVICE_ID,
            expect.objectContaining({ cutoff: 600 })
        );

        await act(() => redo());
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(after));
        expect(committedPatch()).toEqual(after);
        expect(depth()).toBe(1);
        expect(transportStore.value).toEqual(transportBefore);
        expect(committedPatch(OTHER_DEVICE_ID)).toEqual(otherPatch);
    });

    it('restores absent whole-patch state and filterModel leaves after the first patch Undo', async () => {
        const track = projectedTrack();
        replaceTrack({
            ...track,
            devices: track.devices.map((device) => {
                if (device.id !== DEVICE_ID) {
                    return device;
                }
                const { deviceState, ...deviceWithoutState } = device;
                void deviceState;
                return { ...deviceWithoutState, parameterValues: { filterCutoff: 600 } };
            }),
        });
        flushAutomergeStorageWrites();
        fermenterStore.set({});
        const before = hydrateFermenterFromProject(DEVICE_ID);
        if (!before) {
            throw new Error('Expected the initial project patch');
        }
        expect(Object.hasOwn(rawDevice(), 'deviceState')).toBe(false);
        expect(Object.hasOwn(rawDevice().parameterValues, 'filterModel')).toBe(false);

        renderPanel();

        const after = patchNamed('Changed Model', 1800);
        after.filterModel = 2;
        expect(await commit(after)).toBe(true);
        await act(() => undo());

        const raw = rawDevice();
        expect({
            hasDeviceState: Object.hasOwn(raw, 'deviceState'),
            hasFilterModel: Object.hasOwn(raw.parameterValues, 'filterModel'),
            patch: getFermenterState(DEVICE_ID).patch,
            runtimeCutoff: audio.updateDevicePatch.mock.calls.at(-1)?.[2]?.cutoff,
        }).toEqual({
            hasDeviceState: false,
            hasFilterModel: false,
            patch: before,
            runtimeCutoff: 600,
        });
        expect(screen.queryByText('Modified')).toBeNull();
    });

    it('suppresses identical whole-patch loads without touching runtime or history', async () => {
        expect(await commit(cloneFermenterPatch(initialPatch))).toBe(true);

        expect(depth()).toBe(0);
        expect(audio.updateDevicePatch).not.toHaveBeenCalled();
        expect(committedPatch()).toEqual(initialPatch);
    });

    it('hydrates Blank Dough preset context before stepping to Superloaf in Synth', async () => {
        const firstPatch = resolveFermenterPresetPatch('fermenter-init', []);
        const secondPatch = resolveFermenterPresetPatch('fermenter-supersaw', []);
        if (!firstPatch || !secondPatch) {
            throw new Error('Expected both factory patches');
        }
        expect(await commit(firstPatch)).toBe(true);
        fermenterStore.set({});
        renderPanel();
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(firstPatch));
        openPresets();
        fireEvent.click(screen.getByRole('button', { name: /^Synth$/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Next preset' }));
        await waitFor(() => expect(committedPatch()).toEqual(secondPatch));
        expect(getFermenterState(DEVICE_ID).patch).toEqual(secondPatch);
        expect(depth()).toBe(2);
    });

    it('keeps independent A/B edits on both sides and reports Modified only against the active reference', async () => {
        renderPanel();
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(initialPatch));
        const preset = FERMENTER_PRESETS.find((candidate) => candidate.id !== 'fermenter-init');
        if (!preset) {
            throw new Error('Expected a non-init Fermenter preset');
        }

        openPresets();
        fireEvent.click(screen.getByRole('button', { name: preset.name.replace('Fermenter — ', '') }));
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch.name).toBe(preset.name));
        expect(depth()).toBe(1);
        expect(screen.queryByText('Modified')).toBeNull();

        const editedB = cloneFermenterPatch(getFermenterState(DEVICE_ID).patch);
        editedB.name = 'Edited B';
        editedB.macros[2] = 0.91;
        editedB.macroMappings![4]!.targets[0]!.center = 0.63;
        act(() => loadFermenterPatch(DEVICE_ID, editedB));
        expect(screen.getByText('Modified')).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Show patch A' }));
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(initialPatch));
        expect(screen.queryByText('Modified')).toBeNull();

        const editedA = cloneFermenterPatch(initialPatch);
        editedA.name = 'Edited A';
        editedA.macroMappings![0]!.targets[0]!.center = 4321;
        act(() => loadFermenterPatch(DEVICE_ID, editedA));

        fireEvent.click(screen.getByRole('button', { name: 'Show patch B' }));
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(editedB));
        expect(getFermenterState(DEVICE_ID).patch.macroMappings?.[4]?.targets[0]?.center).toBe(0.63);
        expect(screen.getByText('Modified')).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Show patch A' }));
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(editedA));
        expect(screen.getByText('Modified')).toBeInTheDocument();
        expect(depth()).toBe(4);
    });

    it('keeps A/B references and Modified through a real continuous patch commit, then clears them on Undo', async () => {
        const edited = await modifiedAudition();
        expect(depth()).toBe(1);
        fireEvent.click(screen.getByRole('button', { name: 'Show patch A' }));
        await waitFor(() => expect(committedPatch()).toEqual(initialPatch));
        fireEvent.click(screen.getByRole('button', { name: 'Show patch B' }));
        await waitFor(() => expect(committedPatch()).toEqual(edited));
        expect(screen.getByText('Modified')).toBeInTheDocument();
        await act(() => undo());
        await waitFor(() => expect(committedPatch()).toEqual(initialPatch));
        expect(screen.getByRole('button', { name: 'Show patch A' })).toHaveAttribute('aria-disabled', 'true');
        expect(screen.getByRole('button', { name: 'Show patch B' })).toHaveAttribute('aria-disabled', 'true');
        expect(screen.queryByText('Modified')).toBeNull();
    });

    it('keeps the focus on the A key when Undo ends the comparison', async () => {
        await uneditedAudition();
        const compareA = screen.getByRole('button', { name: 'Show patch A' });
        compareA.focus();

        await act(() => undo());

        await waitFor(() => expect(compareA).toHaveAttribute('aria-disabled', 'true'));
        expect(compareA).not.toBeDisabled();
        expect(compareA).toHaveFocus();
    });

    it('keeps the mounted owner when a current-format partial track arrives', async () => {
        const auditioned = await uneditedAudition();
        const ownerToken = readFermenterPatchOwner(DEVICE_ID);
        expect(ownerToken).not.toBeNull();
        const partial = {
            id: 'partial',
            name: 'Partial',
            kind: 'audio',
            clips: [],
            gain: 0.37,
            pan: -0.26,
            notes: 'Unrelated',
        };
        const rawPartial = (): Record<string, unknown> => {
            const root = getCrdtDoc<{ tracks: { tracks: Array<Record<string, unknown>> } }>('root');
            const raw = root?.tracks.tracks.find((track) => track.id === partial.id);
            if (!raw) {
                throw new Error('Expected the unrelated partial track');
            }
            return raw;
        };
        const projectedPartial = (): Track | undefined => {
            const root = getCrdtDoc<{ tracks: unknown }>('root');
            return sanitizeTrackSnapshot(root?.tracks).tracks.find((track) => track.id === partial.id);
        };
        const expectUntouchedPartial = (): void => {
            expect(rawPartial()).toEqual(partial);
            expect(Object.hasOwn(rawPartial(), 'devices')).toBe(false);
        };
        act(() => {
            mutateCrdtDoc<{
                tracks: {
                    tracks: Array<{
                        id: string;
                        name: string;
                        kind: string;
                        clips: unknown[];
                        devices?: unknown[];
                    }>;
                };
            }>({
                id: 'root',
                changeFn: (root) => {
                    root.tracks.tracks.push(partial);
                },
            });
        });
        await waitFor(() => expect(screen.getByRole('slider', { name: /^Brightness$/ })).toBeInTheDocument());
        expectUntouchedPartial();
        const partialIdentity = getObjectId(rawPartial());
        const baseline = structuredClone(projectedPartial());
        if (!baseline) {
            throw new Error('Expected the unrelated projected track');
        }
        const expectCanonicalPartial = (): void => {
            const raw = rawPartial();
            expect(getObjectId(raw)).toBe(partialIdentity);
            for (const [key, value] of Object.entries(partial)) {
                expect(raw[key]).toEqual(value);
            }
            for (const [key, value] of Object.entries(raw)) {
                expect(Object.hasOwn(baseline, key)).toBe(true);
                expect(value).toEqual(Reflect.get(baseline, key));
            }
            expect(projectedPartial()).toEqual(baseline);
        };
        expect(committedPatch()).toEqual(auditioned);
        expect(readFermenterPatchOwner(DEVICE_ID)).toBe(ownerToken);
        expect(screen.getByRole('button', { name: 'Show patch A' })).not.toHaveAttribute('aria-disabled');
        expect(screen.getByRole('button', { name: 'Show patch A' })).toBeEnabled();
        expect(screen.getByRole('button', { name: 'Show patch B' })).not.toHaveAttribute('aria-disabled');
        expect(screen.getByRole('button', { name: 'Show patch B' })).toBeEnabled();
        const next = resolveFermenterPresetPatch('fermenter-init', []);
        if (!next) {
            throw new Error('Expected Blank Dough factory preset');
        }
        const currentPatch = within(screen.getByRole('group', { name: 'Current patch' }));
        fireEvent.click(screen.getByRole('button', { name: /^Blank Dough$/ }));
        await waitFor(() => expect(committedPatch()).toEqual(next));
        expect(getFermenterState(DEVICE_ID).patch).toEqual(next);
        expect(readFermenterPatchFromProjectDevice(projectedTrack().devices[0]!)).toEqual(next);
        expect(currentPatch.getByText(next.name, { exact: true })).toBeInTheDocument();
        expectUntouchedPartial();
        await act(() => undo());
        await waitFor(() => expect(committedPatch()).toEqual(auditioned));
        expect(getFermenterState(DEVICE_ID).patch).toEqual(auditioned);
        expect(readFermenterPatchFromProjectDevice(projectedTrack().devices[0]!)).toEqual(auditioned);
        expect(currentPatch.getByText(auditioned.name, { exact: true })).toBeInTheDocument();
        expectCanonicalPartial();
        await act(() => redo());
        await waitFor(() => expect(committedPatch()).toEqual(next));
        expect(getFermenterState(DEVICE_ID).patch).toEqual(next);
        expect(readFermenterPatchFromProjectDevice(projectedTrack().devices[0]!)).toEqual(next);
        expect(currentPatch.getByText(next.name, { exact: true })).toBeInTheDocument();
        expectCanonicalPartial();
    });

    it('keeps a mounted Fermenter and its owner through malformed raw neighbors', async () => {
        await uneditedAudition();
        const ownerToken = readFermenterPatchOwner(DEVICE_ID);
        expect(ownerToken).not.toBeNull();
        const neighbors: unknown[] = [
            null,
            { id: 'nonarray-devices', devices: null },
            { id: 'null-device', devices: [null] },
        ];
        for (const neighbor of neighbors) {
            act(() => {
                mutateCrdtDoc<{ tracks: { tracks: unknown[] } }>({
                    id: 'root',
                    changeFn: (root) => {
                        root.tracks.tracks.push(neighbor);
                    },
                });
            });
            expect(projectedTrack().id).toBe(TRACK_ID);
            expect(screen.getByRole('slider', { name: /^Brightness$/ })).toBeInTheDocument();
            expect(readFermenterPatchOwner(DEVICE_ID)).toBe(ownerToken);
            expect(screen.getByRole('button', { name: 'Show patch A' })).not.toHaveAttribute('aria-disabled');
            expect(screen.getByRole('button', { name: 'Show patch A' })).toBeEnabled();
        }
    });

    it('clears A/B and Modified when a foreign project patch replaces a local continuous echo', async () => {
        await modifiedAudition();
        const foreign = patchNamed('Foreign project patch', 1200);
        expect(await commit(foreign)).toBe(true);
        await waitFor(() =>
            expect(screen.getByRole('button', { name: 'Show patch A' })).toHaveAttribute('aria-disabled', 'true')
        );
        expect(screen.getByRole('button', { name: 'Show patch B' })).toHaveAttribute('aria-disabled', 'true');
        expect(screen.queryByText('Modified')).toBeNull();
        expect(committedPatch()).toEqual(foreign);
    });

    it('does not carry a local echo or A/B session into an equal-value successor project with reused IDs', async () => {
        const edited = await modifiedAudition();
        const successor = structuredClone(projectedTrack());
        await act(() => activateProject());
        act(() => {
            resetCrdtProjectAuthority('Equal-value successor');
            removeCrdtDoc('root');
            createCrdtDoc('root');
            registerCrdtStorageRuntime();
            replaceTrack(successor);
            flushAutomergeStorageWrites();
        });
        await waitFor(() =>
            expect(screen.getByRole('button', { name: 'Show patch A' })).toHaveAttribute('aria-disabled', 'true')
        );
        expect(screen.getByRole('button', { name: 'Show patch B' })).toHaveAttribute('aria-disabled', 'true');
        expect(screen.queryByText('Modified')).toBeNull();
        expect(committedPatch()).toEqual(edited);
    });

    it('does not mistake an equal-value replacement device for its previous local echo', async () => {
        const edited = await modifiedAudition();
        const owner = structuredClone(projectedTrack());
        act(() => {
            replaceTrack({ ...owner, devices: owner.devices.filter((device) => device.id !== DEVICE_ID) });
            flushAutomergeStorageWrites();
            replaceTrack(owner);
            flushAutomergeStorageWrites();
        });
        await waitFor(() =>
            expect(screen.getByRole('button', { name: 'Show patch A' })).toHaveAttribute('aria-disabled', 'true')
        );
        expect(screen.getByRole('button', { name: 'Show patch B' })).toHaveAttribute('aria-disabled', 'true');
        expect(screen.queryByText('Modified')).toBeNull();
        expect(committedPatch()).toEqual(edited);
    });

    it('retires an unedited preset audition across an equal-value successor project with reused IDs', async () => {
        const auditioned = await uneditedAudition();
        const successor = structuredClone(projectedTrack());
        await act(() => activateProject());
        act(() => {
            resetCrdtProjectAuthority('Unedited equal-value successor');
            removeCrdtDoc('root');
            createCrdtDoc('root');
            registerCrdtStorageRuntime();
            replaceTrack(successor);
            flushAutomergeStorageWrites();
        });
        await waitFor(() =>
            expect(screen.getByRole('button', { name: 'Show patch A' })).toHaveAttribute('aria-disabled', 'true')
        );
        expect(screen.getByRole('button', { name: 'Show patch B' })).toHaveAttribute('aria-disabled', 'true');
        expect(screen.queryByText('Modified')).toBeNull();
        expect(committedPatch()).toEqual(auditioned);
    });

    it('retires an unedited preset audition across an equal-value same-ID device replacement', async () => {
        const auditioned = await uneditedAudition();
        const owner = structuredClone(projectedTrack());
        act(() => {
            replaceTrack({ ...owner, devices: owner.devices.filter((device) => device.id !== DEVICE_ID) });
            flushAutomergeStorageWrites();
            replaceTrack(owner);
            flushAutomergeStorageWrites();
        });
        await waitFor(() =>
            expect(screen.getByRole('button', { name: 'Show patch A' })).toHaveAttribute('aria-disabled', 'true')
        );
        expect(screen.getByRole('button', { name: 'Show patch B' })).toHaveAttribute('aria-disabled', 'true');
        expect(screen.queryByText('Modified')).toBeNull();
        expect(committedPatch()).toEqual(auditioned);
    });

    it('retires an unedited preset audition when device absence is observed before same-ID recreation', async () => {
        const auditioned = await uneditedAudition();
        const owner = structuredClone(projectedTrack());
        act(() => {
            replaceTrack({ ...owner, devices: owner.devices.filter((device) => device.id !== DEVICE_ID) });
            flushAutomergeStorageWrites();
        });
        await waitFor(() =>
            expect(screen.getByRole('button', { name: 'Show patch A' })).toHaveAttribute('aria-disabled', 'true')
        );
        act(() => {
            replaceTrack(owner);
            flushAutomergeStorageWrites();
        });
        await waitFor(() => expect(committedPatch()).toEqual(auditioned));
        expect(screen.getByRole('button', { name: 'Show patch A' })).toHaveAttribute('aria-disabled', 'true');
        expect(screen.getByRole('button', { name: 'Show patch B' })).toHaveAttribute('aria-disabled', 'true');
    });

    it('makes Reset and Randomize one undo step each', async () => {
        renderPanel();
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(initialPatch));

        fireEvent.click(screen.getByRole('button', { name: 'Reset patch to default' }));
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(DEFAULT_PATCH));
        expect(depth()).toBe(1);

        fireEvent.click(screen.getByRole('button', { name: 'Randomize patch' }));
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch.name).toBe('Random'));
        expect(depth()).toBe(2);

        await act(() => undo());
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(DEFAULT_PATCH));
        await act(() => undo());
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(initialPatch));
        expect(depth()).toBe(0);
    });

    it('refuses a frozen target without mutating project, panel, runtime, or history', async () => {
        replaceTrack({ ...projectedTrack(), frozen: true });
        flushAutomergeStorageWrites();
        const before = committedPatch();

        expect(await commit(patchNamed('Frozen refusal', 900))).toBe(false);

        expect(committedPatch()).toEqual(before);
        expect(getFermenterState(DEVICE_ID).patch).toEqual(DEFAULT_PATCH);
        expect(depth()).toBe(0);
        expect(audio.updateDevicePatch).not.toHaveBeenCalled();
        expect(notices).toContainEqual({
            level: 'warning',
            message: 'Unfreeze the track before changing its Fermenter patch.',
        });
    });

    it('clears a modified-slot audition when undo restores another project patch', async () => {
        renderPanel();
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(initialPatch));
        const preset = FERMENTER_PRESETS.find((candidate) => candidate.id !== 'fermenter-init');
        if (!preset) {
            throw new Error('Expected a non-init Fermenter preset');
        }
        openPresets();
        fireEvent.click(screen.getByRole('button', { name: preset.name.replace('Fermenter — ', '') }));
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch.name).toBe(preset.name));

        const editedB = cloneFermenterPatch(getFermenterState(DEVICE_ID).patch);
        editedB.name = 'Edited B';
        act(() => loadFermenterPatch(DEVICE_ID, editedB));
        fireEvent.click(screen.getByRole('button', { name: 'Show patch A' }));
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(initialPatch));
        fireEvent.click(screen.getByRole('button', { name: 'Show patch B' }));
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(editedB));

        await act(() => undo());
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(initialPatch));

        expect(screen.getByRole('button', { name: 'Show patch A' })).toHaveAttribute('aria-disabled', 'true');
        expect(screen.getByRole('button', { name: 'Show patch B' })).toHaveAttribute('aria-disabled', 'true');
        expect(screen.queryByText('Modified')).toBeNull();
    });

    it.each([
        { label: 'macro', apply: loadFermenterPatchWithAudio },
        { label: 'morph', apply: applyMorphedPatch },
    ])('persists $label arrays in raw truth and fresh hydration after a whole patch', async ({ apply }) => {
        const whole = patchNamed('Whole', 1800);
        expect(await commit(whole)).toBe(true);
        const callbacks: FrameRequestCallback[] = [];
        const raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
            callbacks.push(callback);
            return callbacks.length;
        });
        const edited = cloneFermenterPatch(whole);
        edited.macros[0] = 0.8;
        edited.macroMappings![0]!.targets[0]!.center = 0.42;
        act(() => apply(DEVICE_ID, edited));
        expect(callbacks).toHaveLength(1);
        act(() => callbacks[0]!(0));
        await waitFor(() => expect(committedPatch().macros[0]).toBe(0.8));
        flushAutomergeStorageWrites();
        const raw = committedPatch();
        fermenterStore.set({});
        const hydrated = hydrateFermenterFromProject(DEVICE_ID);
        raf.mockRestore();
        expect({
            rawMacro: raw.macros[0],
            rawCenter: raw.macroMappings![0]!.targets[0]!.center,
            hydratedMacro: hydrated!.macros[0],
            hydratedCenter: hydrated!.macroMappings![0]!.targets[0]!.center,
        }).toEqual({ rawMacro: 0.8, rawCenter: 0.42, hydratedMacro: 0.8, hydratedCenter: 0.42 });
    });

    it('redo preserves a whole patch after a pending macro patch', async () => {
        const callbacks = new Map<number, FrameRequestCallback>();
        let nextId = 0;
        const raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
            callbacks.set(++nextId, callback);
            return nextId;
        });
        const cancel = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((id) => {
            callbacks.delete(id);
        });
        const m = cloneFermenterPatch(initialPatch);
        m.macros[0] = 0.8;
        act(() => loadFermenterPatchWithAudio(DEVICE_ID, m));
        const n = patchNamed('Next', 1800);
        expect(await commit(n)).toBe(true);
        await act(() => undo());
        expect(committedPatch()).toEqual(m);
        await act(() => redo());
        raf.mockRestore();
        cancel.mockRestore();
        expect(committedPatch()).toEqual(n);
    });

    it('binary-reopens complete pending-draft Undo and discrete Redo patches through the project owner', async () => {
        vi.stubGlobal('indexedDB', new IDBFactory());
        vi.stubGlobal('IDBKeyRange', IDBKeyRange);
        const { createControlledLockManager } = await import('#/infra/testing/createControlledLockManager');
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        const callbacks = new Map<number, FrameRequestCallback>();
        let nextId = 0;
        vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
            callbacks.set(++nextId, callback);
            return nextId;
        });
        vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((id) => {
            callbacks.delete(id);
        });
        try {
            const m = cloneFermenterPatch(initialPatch);
            m.macros[0] = 0.83;
            m.macroMappings![0]!.targets[0]!.center = 0.47;
            act(() => {
                loadFermenterPatchWithAudio(DEVICE_ID, m);
                setFermenterParamWithAudio(DEVICE_ID, 'filterCutoff', 1234);
            });
            m.filterCutoff = 1234;
            const n = patchNamed('Saved Redo', 1800);
            expect(await commit(n)).toBe(true);
            expect(depth()).toBe(1);
            expect(callbacks.size).toBe(0);
            await act(() => undo());
            expect(committedPatch()).toEqual(m);
            const savedM = new Uint8Array(await exportSdawFile().arrayBuffer());
            await act(() => redo());
            expect(committedPatch()).toEqual(n);
            const savedN = new Uint8Array(await exportSdawFile().arrayBuffer());
            const projectId = projectStore.value?.projectId;
            if (!projectId) {
                throw new Error('Expected the saved project identity');
            }

            expect(await commit(patchNamed('Unsaved successor', 2700))).toBe(true);
            for (const [bytes, expected] of [
                [savedM, m],
                [savedN, n],
            ] as const) {
                const prepared = await prepareExternalProjectDocument(bytes, projectId);
                expect(await prepared.commit({ isQuietAtSwitch: () => true })).toMatchObject({ status: 'replaced' });
                trackStore.hydrate();
                fermenterStore.set({});
                expect(committedPatch()).toEqual(expected);
                expect(projectedTrack().devices[0]!.parameterValues.filterCutoff).toBe(expected.filterCutoff);
                expect(hydrateFermenterFromProject(DEVICE_ID)).toEqual(expected);
                expect(committedPatch(OTHER_DEVICE_ID)).toEqual(otherPatch);
            }
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('admits fresh whole-patch edits after a public load fails before replacing the retained project', async () => {
        const root = getCrdtDoc('root');
        renderPanel();
        await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(initialPatch));
        const stale = prepareFermenterPatchWrite({
            deviceId: DEVICE_ID,
            patch: patchNamed('Queued before failed load', 1200),
            label: 'Queued patch',
        });
        expect(stale?.isCurrent()).toBe(true);
        const failure = new Error('collaboration shutdown failed');
        const entered = Promise.withResolvers<void>();
        const shutdown = Promise.withResolvers<void>();
        setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: () => {
                entered.resolve();
                return shutdown.promise;
            },
        });
        const loading = loadProject({ transaction: runProjectLoadTransaction(), explicit: true });
        await entered.promise;
        const denied = patchNamed('Denied while opening', 1400);
        act(() => loadFermenterPatchWithAudio(DEVICE_ID, denied));
        expect(await commit(denied)).toBe(false);
        expect(getFermenterState(DEVICE_ID).patch).toEqual(initialPatch);
        expect(committedPatch()).toEqual(initialPatch);
        expect(depth()).toBe(0);
        expect(audio.updateDevicePatch).not.toHaveBeenCalled();
        expect(notices.some((notice) => notice.message.includes('project change'))).toBe(true);

        shutdown.reject(failure);
        await expect(loading).resolves.toBe(false);
        expect(getCrdtDoc('root')).toBe(root);
        expect(committedPatch()).toEqual(initialPatch);
        expect(stale?.isCurrent()).toBe(false);
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: leaveSession });

        const next = patchNamed('Fresh after failed load', 1800);
        expect(await commit(next)).toBe(true);
        expect(committedPatch()).toEqual(next);
        expect(readFermenterPatchFromProjectDevice(projectedTrack().devices[0]!)).toEqual(next);
        expect(depth()).toBe(1);
        await act(() => undo());
        expect(committedPatch()).toEqual(initialPatch);
        await act(() => redo());
        expect(committedPatch()).toEqual(next);
        expect(stale?.isCurrent()).toBe(false);

        const callbacks: FrameRequestCallback[] = [];
        const raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
            callbacks.push(callback);
            return callbacks.length;
        });
        const continuous = patchNamed('Fresh continuous frame', 2200);
        act(() => loadFermenterPatchWithAudio(DEVICE_ID, continuous));
        expect(getFermenterState(DEVICE_ID).patch).toEqual(continuous);
        expect(committedPatch()).toEqual(next);
        expect(callbacks).toHaveLength(1);
        act(() => callbacks[0]!(0));
        await waitFor(() => expect(committedPatch()).toEqual(continuous));
        expect(readFermenterPatchFromProjectDevice(projectedTrack().devices[0]!)).toEqual(continuous);
        expect(getFermenterState(DEVICE_ID).patch).toEqual(continuous);
        expect(audio.updateDevicePatch.mock.calls.at(-1)?.[2]?.cutoff).toBe(continuous.filterCutoff);
        expect(depth()).toBe(1);
        raf.mockRestore();
    });

    it('admits a fresh preset after a public New project is withdrawn during successful preparation', async () => {
        const root = getCrdtDoc('root');
        const stale = prepareFermenterPatchWrite({
            deviceId: DEVICE_ID,
            patch: patchNamed('Queued before withdrawn New', 1200),
            label: 'Queued patch',
        });
        expect(stale?.isCurrent()).toBe(true);
        let proceed = true;
        setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: async () => {
                proceed = false;
            },
        });
        await expect(newProject('Withdrawn', { shouldProceed: () => proceed })).resolves.toBe(false);
        expect(getCrdtDoc('root')).toBe(root);
        expect(stale?.isCurrent()).toBe(false);

        const next = patchNamed('Fresh after withdrawn New', 1800);
        expect(await commit(next)).toBe(true);
        expect(committedPatch()).toEqual(next);
        expect(depth()).toBe(1);
        await act(() => undo());
        expect(committedPatch()).toEqual(initialPatch);
        await act(() => redo());
        expect(committedPatch()).toEqual(next);
    });

    it('restores an opened project after public New preparation rejects and admits a fresh preset', async () => {
        const opened = projectStore.value;
        if (!opened) {
            throw new Error('The test project was not opened');
        }
        projectStore.set({ ...opened, initialized: true, loading: false });
        const root = getCrdtDoc('root');
        const stale = prepareFermenterPatchWrite({
            deviceId: DEVICE_ID,
            patch: patchNamed('Queued before rejected New', 1200),
            label: 'Queued patch',
        });
        expect(stale?.isCurrent()).toBe(true);
        const failure = new Error('collaboration shutdown rejected');
        setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: async () => {
                throw failure;
            },
        });
        await expect(newProject('Rejected')).resolves.toBe(false);
        expect(getCrdtDoc('root')).toBe(root);
        expect(committedPatch()).toEqual(initialPatch);
        expect(projectStore.value).toMatchObject({ initialized: true, loading: false });
        expect(stale?.isCurrent()).toBe(false);

        const next = patchNamed('Fresh after rejected New', 1800);
        expect(await commit(next)).toBe(true);
        expect(committedPatch()).toEqual(next);
        expect(depth()).toBe(1);
        await act(() => undo());
        expect(committedPatch()).toEqual(initialPatch);
        await act(() => redo());
        expect(committedPatch()).toEqual(next);
    });

    it('reconciles a pending parameter edit when a queued patch is refused by a revision change', async () => {
        const callbacks = new Map<number, FrameRequestCallback>();
        let nextId = 0;
        const raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
            callbacks.set(++nextId, callback);
            return nextId;
        });
        const cancel = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation((id) => {
            callbacks.delete(id);
        });
        act(() => setFermenterParamWithAudio(DEVICE_ID, 'filterCutoff', 1200));
        const hold = await holdSnapshot();
        let pending!: Promise<boolean>;
        act(() => {
            pending = commitFermenterPatch({ deviceId: DEVICE_ID, patch: patchNamed('Next', 1800), label: 'Audition' });
        });
        hold.change(() => replaceTrack({ ...projectedTrack(), name: 'Concurrent edit' }));
        await act(async () => {
            await hold.finish();
        });
        expect(await pending).toBe(false);
        act(() => {
            for (const callback of callbacks.values()) {
                callback(0);
            }
        });
        flushAutomergeStorageWrites();
        const observed = {
            panel: getFermenterState(DEVICE_ID).patch.filterCutoff,
            project: rawDevice().parameterValues.filterCutoff,
            runtime: audio.updateDevicePatch.mock.calls.at(-1)?.[2]?.cutoff,
        };
        raf.mockRestore();
        cancel.mockRestore();
        expect(observed).toEqual({ panel: 600, project: 600, runtime: 600 });
    });

    it.each(['project', 'device'] as const)(
        'rejects a queued continuous frame after %s replacement without touching successor runtime',
        async (replacement) => {
            const callbacks: FrameRequestCallback[] = [];
            const raf = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
                callbacks.push(callback);
                return callbacks.length;
            });
            const hold = await holdSnapshot();
            act(() => loadFermenterPatchWithAudio(DEVICE_ID, patchNamed('Stale draft', 1200)));
            act(() => callbacks[0]!(0));
            if (replacement === 'project') {
                await activateProject();
            }
            const successor = patchNamed('Successor', 3300);
            hold.change(() =>
                replaceTrack({
                    ...projectedTrack(),
                    devices: projectedTrack().devices.map((device) => {
                        if (device.id !== DEVICE_ID) {
                            return device;
                        }
                        return {
                            ...device,
                            deviceState: toFermenterDeviceState(successor),
                            parameterValues: { filterCutoff: 3300 },
                        };
                    }),
                })
            );
            await act(async () => {
                await hold.finish();
            });
            raf.mockRestore();
            await waitFor(() => expect(committedPatch()).toEqual(successor));
            expect(audio.updateDevicePatch).not.toHaveBeenCalled();
            expect(depth()).toBe(0);
            expect(hydrateFermenterFromProject(DEVICE_ID)).toEqual(successor);
        }
    );

    it.each(['patch-first', 'parameter-first'] as const)(
        'replays a recorded %s macro on one device and keeps its mixed group undoable and redoable',
        async (order) => {
            renderPanel();
            await waitFor(() => expect(getFermenterState(DEVICE_ID).patch).toEqual(initialPatch));
            const next = patchNamed('Recorded patch', 1800);
            startMacroRecording();
            const select = async (): Promise<void> => {
                await act(() => selectFermenterFilterChoice(DEVICE_ID, 'filterModel', 2));
            };
            if (order === 'parameter-first') {
                await select();
            }
            expect(await commit(next)).toBe(true);
            if (order === 'patch-first') {
                await select();
            }
            stopMacroRecording('Patch and parameter');
            const macro = macroStore.value?.macros.at(-1);
            if (!macro) {
                throw new Error('Expected the recorded macro');
            }
            let expectedActionTypes = ['setDeviceParameter', 'setFermenterPatch'];
            if (order === 'patch-first') {
                expectedActionTypes = ['setFermenterPatch', 'setDeviceParameter'];
            }
            expect(macro.actions.map((action) => action.type)).toEqual(expectedActionTypes);
            const expected = readFermenterPatchFromProjectDevice(rawDevice());
            await act(() => undo());
            await act(() => undo());
            expect(readFermenterPatchFromProjectDevice(rawDevice())).toEqual(initialPatch);
            expect(depth()).toBe(0);

            await act(() => executeUserAppAction({ type: 'playMacro', payload: { macroId: macro.id } }));
            expect(readFermenterPatchFromProjectDevice(rawDevice())).toEqual(expected);
            const entries = undoHistoryStore.value?.past ?? [];
            expect(entries).toHaveLength(2);
            expect(entries[0]?.groupId).toBeTruthy();
            expect(entries[1]?.groupId).toBe(entries[0]?.groupId);
            await act(() => undo());
            expect(readFermenterPatchFromProjectDevice(rawDevice())).toEqual(initialPatch);
            expect(depth()).toBe(0);
            await act(() => redo());
            expect(readFermenterPatchFromProjectDevice(rawDevice())).toEqual(expected);
            expect(getFermenterState(DEVICE_ID).patch).toEqual(expected);
            expect(committedPatch(OTHER_DEVICE_ID)).toEqual(otherPatch);
        }
    );

    it.each(['device', 'track'] as const)(
        'restores a patch before its recorded %s removal and replays the complete group',
        async (removed) => {
            const audioEngine = readAudioEngine();
            vi.spyOn(audioEngine, 'setTrackMute').mockImplementation(() => undefined);
            vi.spyOn(audioEngine, 'setTrackGain').mockImplementation(() => undefined);
            vi.spyOn(audioEngine, 'setTrackPan').mockImplementation(() => undefined);
            vi.spyOn(audioEngine, 'setTrackSoloGate').mockImplementation(() => undefined);
            const present = (): boolean => {
                const doc = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root');
                return (
                    doc?.tracks.tracks.some((track) => track.devices.some((device) => device.id === DEVICE_ID)) ?? false
                );
            };
            startMacroRecording();
            expect(await commit(patchNamed('Before removal', 1800))).toBe(true);
            if (removed === 'device') {
                await act(() => executeUserAppAction({ type: 'removeDevice', payload: { deviceId: DEVICE_ID } }));
            } else {
                await act(() => executeUserAppAction({ type: 'removeTrack', payload: { trackId: TRACK_ID } }));
            }
            expect(present()).toBe(false);
            stopMacroRecording('Patch and removal');
            const macro = macroStore.value?.macros.at(-1);
            if (!macro) {
                throw new Error('Expected the recorded removal macro');
            }
            expect(macro.actions.map((action) => action.type)).toEqual([
                'setFermenterPatch',
                removed === 'device' ? 'removeDevice' : 'removeTrack',
            ]);
            await act(() => undo());
            await act(() => undo());
            expect(committedPatch()).toEqual(initialPatch);
            expect(depth()).toBe(0);
            await act(() => executeUserAppAction({ type: 'playMacro', payload: { macroId: macro.id } }));
            expect(present()).toBe(false);
            const entries = undoHistoryStore.value?.past ?? [];
            expect(entries).toHaveLength(2);
            expect(entries[0]?.groupId).toBeTruthy();
            expect(entries[1]?.groupId).toBe(entries[0]?.groupId);
            await act(() => undo());
            expect(committedPatch()).toEqual(initialPatch);
            expect(depth()).toBe(0);
            await act(() => redo());
            expect(present()).toBe(false);
            expect(depth()).toBe(2);
            expect(notices).toEqual([]);
        }
    );

    it('replays repeated whole-patch steps as one recorded group', async () => {
        const first = patchNamed('First recorded patch', 1200);
        const second = patchNamed('Second recorded patch', 1800);
        startMacroRecording();
        expect(await commit(first)).toBe(true);
        expect(await commit(second)).toBe(true);
        stopMacroRecording('Repeated patch');
        const macro = macroStore.value?.macros.at(-1);
        if (!macro) {
            throw new Error('Expected the repeated-patch macro');
        }
        expect(macro.actions.map((action) => action.type)).toEqual(['setFermenterPatch', 'setFermenterPatch']);
        await act(() => undo());
        await act(() => undo());
        expect(committedPatch()).toEqual(initialPatch);
        await act(() => executeUserAppAction({ type: 'playMacro', payload: { macroId: macro.id } }));
        expect(committedPatch()).toEqual(second);
        await act(() => undo());
        expect(committedPatch()).toEqual(initialPatch);
        expect(depth()).toBe(0);
        await act(() => redo());
        expect(committedPatch()).toEqual(second);
        expect(depth()).toBe(2);
        expect(notices).toEqual([]);
    });

    it('merges a pending patch over disjoint peer fields while preserving the peer fields', async () => {
        const next = patchNamed('Staged audition', 1800);
        const prepared = prepareFermenterPatchWrite({ deviceId: DEVICE_ID, patch: next, label: 'Peer rebase' });
        if (!prepared) {
            throw new Error('Expected a current patch owner');
        }
        const handler = getFermenterHandlers().setFermenterPatch;
        const execute = handler.execute;
        let executions = 0;
        const intervention = Promise.withResolvers<void>();
        vi.spyOn(handler, 'execute').mockImplementation((action, context) => {
            const result = execute(action, context);
            executions += 1;
            queueMicrotask(() => {
                try {
                    mutateCrdtDoc<{ tracks: { tracks: Track[] } }>({
                        id: 'root',
                        changeFn: (doc) => {
                            const owner = doc.tracks.tracks[0];
                            const device = owner?.devices[0];
                            if (!owner || !device) {
                                throw new Error('Expected the peer-owned unlisted fields');
                            }
                            owner.gain = 0.21;
                            device.name = 'Peer alias';
                            device.parameterValues.unlisted = 11;
                        },
                    });
                    trackStore.hydrate();
                    intervention.resolve();
                } catch (error) {
                    intervention.reject(error);
                }
            });
            return result;
        });
        await act(async () => {
            const result = await executeAppActionBatch([prepared.action()], {
                skipUndo: true,
                skipMacroRecording: true,
            });
            expect(result.status).toBe('committed');
        });
        prepared.release();
        await intervention.promise;
        expect(executions).toBe(1);
        expect(committedPatch()).toEqual(next);
        expect(projectedTrack().devices[0]).toEqual(rawDevice());
        expect(rawDevice().name).toBe('Peer alias');
        expect(rawDevice().parameterValues.unlisted).toBe(11);
        expect(projectedTrack().gain).toBe(0.21);
        expect(committedPatch(OTHER_DEVICE_ID)).toEqual(otherPatch);
        expect(depth()).toBe(0);
    });

    it('releases owned publication observation when the staged projection throws', async () => {
        const subscribe = trackStore.subscribe;
        const releases: Array<ReturnType<typeof vi.fn<() => void>>> = [];
        vi.spyOn(trackStore, 'subscribe').mockImplementation((listener) => {
            const release = vi.fn(subscribe(listener));
            releases.push(release);
            return release;
        });
        const set = trackStore.set;
        let failed = false;
        vi.spyOn(trackStore, 'set').mockImplementation((state) => {
            if (!failed) {
                failed = true;
                throw new Error('Owned projection publication failed');
            }
            set(state);
        });
        expect(await commit(patchNamed('Refused staged write', 1800))).toBe(false);
        expect(failed).toBe(true);
        expect(releases).toHaveLength(1);
        expect(releases[0]).toHaveBeenCalledOnce();
        expect(committedPatch()).toEqual(initialPatch);
        expect(depth()).toBe(0);
        expect(audio.updateDevicePatch).toHaveBeenCalledOnce();
        expect(audio.updateDevicePatch).toHaveBeenCalledWith(
            TRACK_ID,
            DEVICE_ID,
            expect.objectContaining({ cutoff: 600 })
        );
    });

    it.each(['commit', 'undo', 'redo'] as const)(
        'refuses %s when raw presence changes after beforeCommit and beforeMutation',
        async (route) => {
            const next = patchNamed('Published audition', 1800);
            if (route !== 'commit') {
                expect(await commit(next)).toBe(true);
            }
            if (route === 'redo') {
                await act(() => undo());
            }
            const beforeDepth = depth();
            const beforeFuture = undoHistoryStore.value?.future.length;
            audio.updateDevicePatch.mockClear();
            const handler = getFermenterHandlers().setFermenterPatch;
            const execute = handler.execute;
            let injected = false;
            vi.spyOn(handler, 'execute').mockImplementation((action, context) => {
                const result = execute(action, context);
                if (!result || !('commitValidation' in result) || !result.commitValidation) {
                    return result;
                }
                const validation = result.commitValidation;
                return {
                    ...result,
                    commitValidation: {
                        ...validation,
                        beforeCommit: () => {
                            const failure = validation.beforeCommit();
                            expect(failure).toBeNull();
                            if (!injected) {
                                injected = true;
                                mutateCrdtDoc<{ tracks: { tracks: Track[] } }>({
                                    id: 'root',
                                    changeFn: (doc) => {
                                        const target = doc.tracks.tracks[0]?.devices[0];
                                        if (!target) {
                                            throw new Error('Expected the raw source before mutation');
                                        }
                                        target.parameterValues.filterModel = 0;
                                    },
                                });
                                trackStore.hydrate();
                            }
                            return failure;
                        },
                    },
                };
            });
            if (route === 'commit') {
                expect(await commit(next)).toBe(false);
            } else if (route === 'undo') {
                await act(() => undo());
            } else {
                await act(() => redo());
            }
            expect(injected).toBe(true);
            expect(readFermenterPatchFromProjectDevice(rawDevice())).toEqual(route === 'undo' ? next : initialPatch);
            expect(Object.hasOwn(rawDevice().parameterValues, 'filterModel')).toBe(true);
            expect(projectedTrack().devices[0]).toEqual(rawDevice());
            expect(depth()).toBe(beforeDepth);
            expect(undoHistoryStore.value?.future).toHaveLength(beforeFuture ?? 0);
            expect(audio.updateDevicePatch).not.toHaveBeenCalled();
        }
    );

    it.each([
        { route: 'frame', peer: false },
        { route: 'frame', peer: true },
        { route: 'batch', peer: false },
        { route: 'batch', peer: true },
    ])('publishes an entire two-device $route or refuses it with peer intervention=$peer', async ({ route, peer }) => {
        const first = patchNamed('Frame A', 1800);
        const second = patchNamed('Frame B', 2800);
        const foreign = patchNamed('Peer B', 3400);
        const [firstWrite, secondWrite] = [
            prepareFermenterPatchWrite({ deviceId: DEVICE_ID, patch: first, label: 'Frame A', continuous: true }),
            prepareFermenterPatchWrite({
                deviceId: OTHER_DEVICE_ID,
                patch: second,
                label: 'Frame B',
                continuous: true,
            }),
        ];
        if (!firstWrite || !secondWrite) {
            throw new Error('Expected both current frame owners');
        }
        const handler = getFermenterHandlers().setFermenterPatch;
        const execute = handler.execute;
        let executions = 0;
        const intervention = Promise.withResolvers<void>();
        vi.spyOn(handler, 'execute').mockImplementation((action, context) => {
            const result = execute(action, context);
            executions += 1;
            if (peer && executions === 2) {
                queueMicrotask(() => {
                    try {
                        mutateCrdtDoc<{ tracks: { tracks: Track[] } }>({
                            id: 'root',
                            changeFn: (doc) => {
                                const target = doc.tracks.tracks[0]?.devices[1];
                                if (!target) {
                                    throw new Error('Expected the second raw frame owner');
                                }
                                target.deviceState = toFermenterDeviceState(foreign);
                                target.parameterValues.filterCutoff = foreign.filterCutoff;
                            },
                        });
                        trackStore.hydrate();
                        intervention.resolve();
                    } catch (error) {
                        intervention.reject(error);
                    }
                });
            }
            return result;
        });
        if (route === 'frame') {
            await act(() => commitFermenterPatchFrame([firstWrite, secondWrite]));
        } else {
            await act(async () => {
                const result = await executeAppActionBatch([firstWrite.action(), secondWrite.action()], {
                    skipUndo: true,
                    skipMacroRecording: true,
                });
                expect(result.status).toBe(peer ? 'conflicted' : 'committed');
                if (result.status === 'conflicted') {
                    expect(result.reason).toContain('Device patch source changed before publication');
                }
            });
            firstWrite.release();
            secondWrite.release();
        }
        if (peer) {
            await intervention.promise;
        }
        expect(executions).toBe(2);
        expect(committedPatch()).toEqual(peer ? initialPatch : first);
        expect(committedPatch(OTHER_DEVICE_ID)).toEqual(peer ? foreign : second);
        expect(projectedTrack().devices).toEqual([rawDevice(), rawDevice(OTHER_DEVICE_ID)]);
        expect(depth()).toBe(0);
        if (peer) {
            expect(audio.updateDevicePatch).not.toHaveBeenCalled();
            expect(notices).toEqual([]);
        } else {
            expect(audio.updateDevicePatch).toHaveBeenCalledTimes(2);
            expect(notices).toEqual([]);
        }
    });

    it.each(['patch', 'presence', 'incarnation'] as const)(
        'refuses a post-staging peer %s without publishing or compensating over its raw truth',
        async (change) => {
            const handler = getFermenterHandlers().setFermenterPatch;
            const execute = handler.execute;
            const baseline = structuredClone(projectedTrack().devices[0]);
            const peer = patchNamed('Peer patch', 3100);
            const intervention = Promise.withResolvers<void>();
            let injected = false;
            vi.spyOn(handler, 'execute').mockImplementation((action, context) => {
                const result = execute(action, context);
                if (!injected) {
                    injected = true;
                    queueMicrotask(() => {
                        try {
                            mutateCrdtDoc<{ tracks: { tracks: Track[] } }>({
                                id: 'root',
                                changeFn: (doc) => {
                                    const owner = doc.tracks.tracks.find((track) => track.id === TRACK_ID);
                                    const index = owner?.devices.findIndex((device) => device.id === DEVICE_ID) ?? -1;
                                    const target = owner?.devices[index];
                                    if (!owner || !target || !baseline) {
                                        throw new Error('Expected the peer-owned Fermenter source');
                                    }
                                    if (change === 'patch') {
                                        target.deviceState = toFermenterDeviceState(peer);
                                        target.parameterValues.filterCutoff = 3100;
                                    } else if (change === 'presence') {
                                        target.parameterValues.filterModel = 0;
                                    } else {
                                        owner.devices[index] = baseline;
                                    }
                                },
                            });
                            trackStore.hydrate();
                            intervention.resolve();
                        } catch (error) {
                            intervention.reject(error);
                        }
                    });
                }
                return result;
            });
            const committed = await commit(patchNamed('Refused audition', 1800));
            await intervention.promise;
            expect(committed).toBe(false);
            expect(committedPatch()).toEqual(change === 'patch' ? peer : initialPatch);
            expect(projectedTrack().devices[0]).toEqual(rawDevice());
            expect(Object.hasOwn(rawDevice().parameterValues, 'filterModel')).toBe(change === 'presence');
            expect(depth()).toBe(0);
            expect(audio.updateDevicePatch).not.toHaveBeenCalled();
        }
    );

    it('refuses a queued action after a non-target project revision', async () => {
        const hold = await holdSnapshot();
        let pending!: Promise<boolean>;
        act(() => {
            pending = commitFermenterPatch({ deviceId: DEVICE_ID, patch: patchNamed('Stale', 700), label: 'Audition' });
        });
        hold.change(() => {
            replaceTrack({ ...projectedTrack(), name: 'Renamed while the patch action was queued' });
        });
        await act(async () => {
            await hold.finish();
        });
        expect(await pending).toBe(false);

        expect(projectedTrack().name).toBe('Renamed while the patch action was queued');
        expect(rawDevice().type).toBe('fermenter');
        expect(committedPatch()).toEqual(initialPatch);
        expect(depth()).toBe(0);
        expect(audio.updateDevicePatch).not.toHaveBeenCalled();
    });
});
