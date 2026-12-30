import { type ReactElement } from 'react';

import * as Automerge from '@automerge/automerge';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { registerDeviceStateCopiers } from '#/app/registerDeviceStateCopiers';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore, type Track } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { readAudioEngine } from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    executeUserAppAction,
    isAppActionConflictError,
    reconcileSessionUndoForProject,
    redo,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
    stampSessionUndoWitness,
    undo,
} from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    captureDurableDocumentWitness,
    createCrdtDoc,
    getCrdtDoc,
    mutateCrdtDoc,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';

import { useTracks } from '../../../hooks/useTracks';
import { DeviceChainSection } from '../DeviceChainSection';

const TRACK_ID = 'midi-fx-track';
const PROJECT_ID = 'midi-fx-session-undo-project';
const UNDO_SESSION_KEY = 'sourdaw-undo-session';

const stubArrangementEventBus: Parameters<typeof setArrangementEventBus>[0] = {
    emit: () => Promise.resolve(),
};

const MidiFxHarness = (): ReactElement => {
    const { tracks } = useTracks();
    const track = tracks.find((candidate) => candidate.id === TRACK_ID);
    return track ? <DeviceChainSection track={track} /> : <div />;
};

const midiFxRow = (): HTMLElement => screen.getByRole('button', { name: 'Arpeggiator' });

const queryMidiFxRow = (): HTMLElement | null => screen.queryByRole('button', { name: 'Arpeggiator' });

const addArpeggiatorFromUi = (): void => {
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Add effect to Synth Lead' }), {
        button: 0,
        ctrlKey: false,
    });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Arpeggiator' }));
};

const chooseInRowMenu = (entry: string): void => {
    fireEvent.contextMenu(midiFxRow());
    fireEvent.click(screen.getByRole('menuitem', { name: entry }));
};

function currentMidiFx() {
    return trackStore.value?.tracks.find((candidate) => candidate.id === TRACK_ID)?.midiFx ?? [];
}

function crdtMidiFx() {
    const doc = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root');
    return doc?.tracks.tracks.find((candidate) => candidate.id === TRACK_ID)?.midiFx ?? [];
}

function reconcileSession(): void {
    reconcileSessionUndoForProject({ projectId: PROJECT_ID, captureWitness: captureDurableDocumentWitness });
}

describe('Mixer MIDI FX undo & session replay integration', () => {
    let addMidiFxSpy: ReturnType<typeof vi.spyOn>;
    let updateMidiFxBypassSpy: ReturnType<typeof vi.spyOn>;
    let updateMidiFxParamSpy: ReturnType<typeof vi.spyOn>;
    let removeMidiFxSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        fillAudioEngineToken();
        const audioEngine = readAudioEngine();
        addMidiFxSpy = vi.spyOn(audioEngine, 'addMidiFxToStrip').mockImplementation(() => undefined);
        updateMidiFxBypassSpy = vi.spyOn(audioEngine, 'updateMidiFxBypass').mockImplementation(() => undefined);
        updateMidiFxParamSpy = vi.spyOn(audioEngine, 'updateMidiFxParam').mockImplementation(() => undefined);
        removeMidiFxSpy = vi.spyOn(audioEngine, 'removeMidiFxFromStrip').mockImplementation(() => undefined);

        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('midi fx undo integration');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setArrangementEventBus(stubArrangementEventBus);
        setNotificationEventBus({ emit: async () => undefined, on: () => () => undefined });
        agentProjectRepairStateStore.set(null);
        trackStore.set({
            tracks: [createTrack({ id: TRACK_ID, name: 'Synth Lead', kind: 'midi' })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        agentProjectRepairStateStore.set(null);
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        sessionStorage.removeItem(UNDO_SESSION_KEY);
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('adds, drags/commits parameters, toggles bypass, and removes with full undo, redo, CRDT, and audio sync', async () => {
        render(<MidiFxHarness />);

        // 1. Add Arpeggiator from the UI
        addArpeggiatorFromUi();

        await vi.waitFor(() => {
            expect(currentMidiFx()).toHaveLength(1);
        });
        const added = currentMidiFx()[0]!;
        expect(added).toMatchObject({ name: 'Arpeggiator', type: 'arp', bypassed: false, parameterValues: {} });
        expect(added.id).toMatch(/^midi-fx-command-/);
        expect(crdtMidiFx()).toEqual(currentMidiFx());
        expect(addMidiFxSpy).toHaveBeenCalledWith(TRACK_ID, added.id, 'arp');
        expect(midiFxRow()).toBeInTheDocument();

        // 2. Transient drag preview updates AudioEngine without recording undo or CRDT truth, then commits once on release
        fireEvent.click(screen.getByRole('button', { name: 'Arpeggiator' }));
        const rateSlider = screen.getByRole('slider', { name: /Arpeggiator 1 rate/i });

        const pastCountBeforeDrag = undoHistoryStore.value?.past.length ?? 0;
        fireEvent.pointerDown(rateSlider, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(rateSlider, { pointerId: 1, clientY: 75 });

        expect(updateMidiFxParamSpy).toHaveBeenCalledWith(TRACK_ID, added.id, 'rate', 0.375);
        expect(undoHistoryStore.value?.past).toHaveLength(pastCountBeforeDrag);
        expect(currentMidiFx()[0]?.parameterValues).toEqual({});

        fireEvent.pointerUp(rateSlider, { pointerId: 1 });
        await vi.waitFor(() => {
            expect(currentMidiFx()[0]?.parameterValues).toEqual({ rate: 0.375 });
        });
        expect(crdtMidiFx()[0]?.parameterValues).toEqual({ rate: 0.375 });
        expect(undoHistoryStore.value?.past).toHaveLength(pastCountBeforeDrag + 1);

        // 3. Toggle bypass from the UI row menu
        chooseInRowMenu('Bypass');
        await vi.waitFor(() => {
            expect(currentMidiFx()[0]?.bypassed).toBe(true);
        });
        expect(crdtMidiFx()[0]?.bypassed).toBe(true);
        expect(updateMidiFxBypassSpy).toHaveBeenCalledWith(TRACK_ID, added.id, true);
        expect(midiFxRow()).toHaveAccessibleDescription('MIDI effect Bypassed');

        // 4. Remove from the UI row menu
        chooseInRowMenu('Remove');
        await vi.waitFor(() => {
            expect(currentMidiFx()).toHaveLength(0);
        });
        expect(crdtMidiFx()).toEqual([]);
        expect(removeMidiFxSpy).toHaveBeenCalledWith(TRACK_ID, added.id);
        expect(queryMidiFxRow()).not.toBeInTheDocument();
        expect(undoHistoryStore.value?.past).toHaveLength(4);

        // 5. Undo remove -> restores Arpeggiator with bypassed: true and rate: 0.375 and syncs AudioEngine
        addMidiFxSpy.mockClear();
        updateMidiFxBypassSpy.mockClear();
        updateMidiFxParamSpy.mockClear();
        await act(async () => {
            await undo();
        });
        expect(currentMidiFx()).toEqual([
            { id: added.id, name: 'Arpeggiator', type: 'arp', bypassed: true, parameterValues: { rate: 0.375 } },
        ]);
        expect(crdtMidiFx()).toEqual(currentMidiFx());
        expect(addMidiFxSpy).toHaveBeenCalledWith(TRACK_ID, added.id, 'arp');
        expect(updateMidiFxBypassSpy).toHaveBeenCalledWith(TRACK_ID, added.id, true);
        expect(updateMidiFxParamSpy).toHaveBeenCalledWith(TRACK_ID, added.id, 'rate', 0.375);
        await vi.waitFor(() => {
            expect(midiFxRow()).toBeInTheDocument();
        });

        // 6. Undo bypass -> restores bypassed: false
        await act(async () => {
            await undo();
        });
        expect(currentMidiFx()[0]?.bypassed).toBe(false);
        expect(updateMidiFxBypassSpy).toHaveBeenLastCalledWith(TRACK_ID, added.id, false);

        // 7. Undo parameter edit -> deletes previously unset 'rate' parameter and resets engine to fallback
        await act(async () => {
            await undo();
        });
        expect(currentMidiFx()[0]?.parameterValues).toEqual({});
        expect(crdtMidiFx()[0]?.parameterValues).toEqual({});
        expect(updateMidiFxParamSpy).toHaveBeenLastCalledWith(TRACK_ID, added.id, 'rate', 0.25);

        // 8. Undo add -> removes Arpeggiator completely
        await act(async () => {
            await undo();
        });
        expect(currentMidiFx()).toEqual([]);
        expect(crdtMidiFx()).toEqual([]);
        await vi.waitFor(() => {
            expect(queryMidiFxRow()).not.toBeInTheDocument();
        });

        // 9. Redo all 4 steps back to removed state
        addMidiFxSpy.mockClear();
        updateMidiFxParamSpy.mockClear();
        updateMidiFxBypassSpy.mockClear();
        removeMidiFxSpy.mockClear();

        await act(async () => {
            await redo();
        });
        expect(currentMidiFx()).toHaveLength(1);
        expect(crdtMidiFx()).toEqual(currentMidiFx());
        expect(addMidiFxSpy).toHaveBeenCalledWith(TRACK_ID, added.id, 'arp');

        await act(async () => {
            await redo();
        });
        expect(currentMidiFx()[0]?.parameterValues).toEqual({ rate: 0.375 });
        expect(crdtMidiFx()[0]?.parameterValues).toEqual({ rate: 0.375 });
        expect(updateMidiFxParamSpy).toHaveBeenLastCalledWith(TRACK_ID, added.id, 'rate', 0.375);

        await act(async () => {
            await redo();
        });
        expect(currentMidiFx()[0]?.bypassed).toBe(true);
        expect(crdtMidiFx()[0]?.bypassed).toBe(true);
        expect(updateMidiFxBypassSpy).toHaveBeenLastCalledWith(TRACK_ID, added.id, true);

        await act(async () => {
            await redo();
        });
        expect(currentMidiFx()).toEqual([]);
        expect(crdtMidiFx()).toEqual([]);
        expect(removeMidiFxSpy).toHaveBeenCalledWith(TRACK_ID, added.id);
    });

    it('restores MIDI FX undo history across a real Automerge save/reload and executes undo and redo cleanly', async () => {
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        reconcileSession();

        await executeUserAppAction({
            type: 'addMidiFx',
            payload: { trackId: TRACK_ID, fxType: 'arp', name: 'Arpeggiator', fxId: 'fx-reload' },
        });
        await executeAppAction({
            type: 'updateMidiFxParam',
            payload: { trackId: TRACK_ID, fxId: 'fx-reload', paramId: 'rate', value: 0.5 },
        });
        await executeAppAction({
            type: 'bypassMidiFx',
            payload: { trackId: TRACK_ID, fxId: 'fx-reload', bypassed: true },
        });
        await executeAppAction({
            type: 'removeMidiFx',
            payload: { trackId: TRACK_ID, fxId: 'fx-reload' },
        });
        expect(currentMidiFx()).toEqual([]);

        flushAutomergeStorageWrites();
        stampSessionUndoWitness();
        const savedDoc = getCrdtDoc('root');
        if (!savedDoc) {
            throw new Error('Expected saved CRDT document');
        }
        const savedBytes = Automerge.save(savedDoc);

        // Tear down live state as if the app restarted
        removeCrdtDoc('root');
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }), {
            deferSessionRestore: true,
        });
        expect(undoStore.value).toMatchObject({ past: [], future: [] });

        // Reload saved document and reconcile session undo
        replaceCrdtDoc({ id: 'root', doc: Automerge.load(savedBytes) });
        projectCrdtToStores({ resetProjections: true });
        reconcileSession();

        expect(undoStore.value?.past.map((entry) => entry.label)).toEqual([
            'Add Arpeggiator',
            'Set Arpeggiator rate',
            'Bypass MIDI FX',
            'Remove Arpeggiator',
        ]);
        expect(currentMidiFx()).toEqual([]);

        // Undo all 4 restored steps
        addMidiFxSpy.mockClear();
        updateMidiFxBypassSpy.mockClear();
        updateMidiFxParamSpy.mockClear();
        removeMidiFxSpy.mockClear();

        await undo();
        expect(currentMidiFx()).toEqual([
            { id: 'fx-reload', name: 'Arpeggiator', type: 'arp', bypassed: true, parameterValues: { rate: 0.5 } },
        ]);
        expect(crdtMidiFx()).toEqual(currentMidiFx());
        expect(addMidiFxSpy).toHaveBeenLastCalledWith(TRACK_ID, 'fx-reload', 'arp');
        expect(updateMidiFxBypassSpy).toHaveBeenLastCalledWith(TRACK_ID, 'fx-reload', true);
        expect(updateMidiFxParamSpy).toHaveBeenLastCalledWith(TRACK_ID, 'fx-reload', 'rate', 0.5);

        await undo();
        expect(currentMidiFx()[0]?.bypassed).toBe(false);
        expect(crdtMidiFx()[0]?.bypassed).toBe(false);
        expect(updateMidiFxBypassSpy).toHaveBeenLastCalledWith(TRACK_ID, 'fx-reload', false);

        await undo();
        expect(currentMidiFx()[0]?.parameterValues).toEqual({});
        expect(crdtMidiFx()[0]?.parameterValues).toEqual({});
        expect(updateMidiFxParamSpy).toHaveBeenLastCalledWith(TRACK_ID, 'fx-reload', 'rate', 0.25);

        await undo();
        expect(currentMidiFx()).toEqual([]);
        expect(crdtMidiFx()).toEqual([]);
        expect(removeMidiFxSpy).toHaveBeenLastCalledWith(TRACK_ID, 'fx-reload');

        // Redo all 4 restored steps
        addMidiFxSpy.mockClear();
        updateMidiFxParamSpy.mockClear();
        updateMidiFxBypassSpy.mockClear();
        removeMidiFxSpy.mockClear();

        await redo();
        expect(currentMidiFx()).toHaveLength(1);
        expect(crdtMidiFx()).toEqual(currentMidiFx());
        expect(addMidiFxSpy).toHaveBeenLastCalledWith(TRACK_ID, 'fx-reload', 'arp');

        await redo();
        expect(currentMidiFx()[0]?.parameterValues).toEqual({ rate: 0.5 });
        expect(crdtMidiFx()[0]?.parameterValues).toEqual({ rate: 0.5 });
        expect(updateMidiFxParamSpy).toHaveBeenLastCalledWith(TRACK_ID, 'fx-reload', 'rate', 0.5);

        await redo();
        expect(currentMidiFx()[0]?.bypassed).toBe(true);
        expect(crdtMidiFx()[0]?.bypassed).toBe(true);
        expect(updateMidiFxBypassSpy).toHaveBeenLastCalledWith(TRACK_ID, 'fx-reload', true);

        await redo();
        expect(currentMidiFx()).toEqual([]);
        expect(crdtMidiFx()).toEqual([]);
        expect(removeMidiFxSpy).toHaveBeenLastCalledWith(TRACK_ID, 'fx-reload');
    });

    it('executes addMidiFx with restore and omitted fxId through executeAppAction without minting a random id', async () => {
        const restoredFx = {
            id: 'fx-restored-no-id',
            name: 'Velocity Restored',
            type: 'velocity' as const,
            bypassed: true,
            parameterValues: { scale: 1.25 },
        };
        await executeAppAction({
            type: 'addMidiFx',
            payload: {
                trackId: TRACK_ID,
                fxType: 'velocity',
                restore: { fx: restoredFx, atIndex: 0 },
            },
        });

        expect(currentMidiFx()).toEqual([restoredFx]);
        expect(crdtMidiFx()).toEqual([restoredFx]);
        expect(addMidiFxSpy).toHaveBeenCalledWith(TRACK_ID, 'fx-restored-no-id', 'velocity');
        expect(updateMidiFxBypassSpy).toHaveBeenCalledWith(TRACK_ID, 'fx-restored-no-id', true);
        expect(updateMidiFxParamSpy).toHaveBeenCalledWith(TRACK_ID, 'fx-restored-no-id', 'scale', 1.25);

        await undo();
        expect(currentMidiFx()).toEqual([]);
        expect(crdtMidiFx()).toEqual([]);
        expect(removeMidiFxSpy).toHaveBeenCalledWith(TRACK_ID, 'fx-restored-no-id');
    });

    it('restores AudioEngine when a transient knob drag commit in MidiFxSection is refused by admission', async () => {
        render(<MidiFxHarness />);
        addArpeggiatorFromUi();
        await vi.waitFor(() => {
            expect(currentMidiFx()).toHaveLength(1);
        });
        const added = currentMidiFx()[0]!;

        fireEvent.click(screen.getByRole('button', { name: 'Arpeggiator' }));
        const rateSlider = screen.getByRole('slider', { name: /Arpeggiator 1 rate/i });

        agentProjectRepairStateStore.set({
            audioGraphValid: false,
            detectedRevision: 'rev-1',
            inspectionAvailable: false,
            projectInvariantsValid: false,
            rawProjectRetained: true,
            repairCandidates: [{ kind: 'repair-project-invariants', targetIds: [TRACK_ID] }],
            status: 'repair-required',
        });

        fireEvent.pointerDown(rateSlider, { button: 0, pointerId: 1, clientY: 100 });
        fireEvent.pointerMove(rateSlider, { pointerId: 1, clientY: 75 });
        expect(updateMidiFxParamSpy).toHaveBeenLastCalledWith(TRACK_ID, added.id, 'rate', 0.375);

        updateMidiFxParamSpy.mockClear();
        fireEvent.pointerUp(rateSlider, { pointerId: 1 });

        await vi.waitFor(() => {
            expect(updateMidiFxParamSpy).toHaveBeenCalledWith(TRACK_ID, added.id, 'rate', 0.25);
        });
        expect(currentMidiFx()[0]?.parameterValues).toEqual({});
        expect(crdtMidiFx()[0]?.parameterValues).toEqual({});
        expect(rateSlider).toHaveAttribute('aria-valuenow', '0.25');
    });

    it('refuses guarded undo and guarded executeAppAction on peer divergence without overwriting live state', async () => {
        await executeUserAppAction({
            type: 'addMidiFx',
            payload: { trackId: TRACK_ID, fxType: 'arp', name: 'Arpeggiator', fxId: 'fx-div' },
        });
        await executeAppAction({
            type: 'updateMidiFxParam',
            payload: { trackId: TRACK_ID, fxId: 'fx-div', paramId: 'rate', value: 0.5 },
        });
        await executeAppAction({
            type: 'bypassMidiFx',
            payload: { trackId: TRACK_ID, fxId: 'fx-div', bypassed: true },
        });
        flushAutomergeStorageWrites();

        // Out-of-band peer edit flips bypassed back to false
        mutateCrdtDoc<{ tracks: { tracks: Track[] } }>({
            id: 'root',
            changeFn: (doc) => {
                doc.tracks.tracks[0]!.midiFx[0]!.bypassed = false;
            },
        });
        trackStore.hydrate();
        updateMidiFxBypassSpy.mockClear();

        const bypassUndo = await undo();
        expect(bypassUndo).toEqual({ headConsumed: false });
        expect(currentMidiFx()[0]?.bypassed).toBe(false);
        expect(crdtMidiFx()[0]?.bypassed).toBe(false);
        expect(updateMidiFxBypassSpy).not.toHaveBeenCalled();

        // Out-of-band peer edit changes rate to 0.99; undo of param edit cannot bypass the head conflict
        mutateCrdtDoc<{ tracks: { tracks: Track[] } }>({
            id: 'root',
            changeFn: (doc) => {
                doc.tracks.tracks[0]!.midiFx[0]!.parameterValues.rate = 0.99;
            },
        });
        trackStore.hydrate();
        updateMidiFxParamSpy.mockClear();

        const paramUndo = await undo();
        expect(paramUndo).toEqual({ headConsumed: false });
        expect(currentMidiFx()[0]?.parameterValues.rate).toBe(0.99);
        expect(crdtMidiFx()[0]?.parameterValues.rate).toBe(0.99);
        expect(updateMidiFxParamSpy).not.toHaveBeenCalled();

        // Direct guarded actions against diverged state throw AppActionConflictError and write nothing
        removeMidiFxSpy.mockClear();
        let caughtRemove: unknown;
        try {
            await executeAppAction({
                type: 'removeMidiFx',
                payload: {
                    trackId: TRACK_ID,
                    fxId: 'fx-div',
                    expectedMidiFxIds: ['fx-div'],
                    expectedFx: {
                        id: 'fx-div',
                        name: 'Arpeggiator',
                        type: 'arp',
                        bypassed: false,
                        parameterValues: { rate: 0.5 },
                    },
                },
            });
        } catch (error) {
            caughtRemove = error;
        }
        expect(isAppActionConflictError(caughtRemove)).toBe(true);
        expect(currentMidiFx()[0]?.parameterValues.rate).toBe(0.99);
        expect(crdtMidiFx()[0]?.parameterValues.rate).toBe(0.99);
        expect(removeMidiFxSpy).not.toHaveBeenCalled();

        addMidiFxSpy.mockClear();
        let caughtAdd: unknown;
        try {
            await executeAppAction({
                type: 'addMidiFx',
                payload: {
                    trackId: TRACK_ID,
                    fxType: 'velocity',
                    fxId: 'fx-2',
                    expectedMidiFxIds: [],
                },
            });
        } catch (error) {
            caughtAdd = error;
        }
        expect(isAppActionConflictError(caughtAdd)).toBe(true);
        expect(currentMidiFx()).toHaveLength(1);
        expect(addMidiFxSpy).not.toHaveBeenCalled();
    });

    it('commits multi-step MIDI FX batches with requireCompensation and rolls back on failure', async () => {
        const committed = await executeAppActionBatch(
            [
                {
                    type: 'addMidiFx',
                    payload: { trackId: TRACK_ID, fxType: 'velocity', name: 'Velocity', fxId: 'fx-batch' },
                },
                {
                    type: 'updateMidiFxParam',
                    payload: { trackId: TRACK_ID, fxId: 'fx-batch', paramId: 'scale', value: 1.5 },
                },
                {
                    type: 'bypassMidiFx',
                    payload: { trackId: TRACK_ID, fxId: 'fx-batch', bypassed: true },
                },
            ],
            {
                groupId: 'midi-fx-batch-commit',
                groupLabel: 'Add and configure Velocity',
                source: 'manual',
                requireCompensation: true,
            }
        );

        expect(committed.status).toBe('committed');
        expect(currentMidiFx()).toEqual([
            {
                id: 'fx-batch',
                name: 'Velocity',
                type: 'velocity',
                bypassed: true,
                parameterValues: { scale: 1.5 },
            },
        ]);
        expect(crdtMidiFx()).toEqual(currentMidiFx());

        // Now verify mid-execution abort compensation after steps 0 and 1 execute inside a compensated batch
        addMidiFxSpy.mockClear();
        updateMidiFxParamSpy.mockClear();
        updateMidiFxBypassSpy.mockClear();
        removeMidiFxSpy.mockClear();

        const aborted = await executeAppActionBatch(
            [
                {
                    type: 'addMidiFx',
                    payload: { trackId: TRACK_ID, fxType: 'probability', name: 'Probability', fxId: 'fx-abort' },
                },
                {
                    type: 'updateMidiFxParam',
                    payload: { trackId: TRACK_ID, fxId: 'fx-abort', paramId: 'chance', value: 60 },
                },
                {
                    type: 'bypassMidiFx',
                    payload: { trackId: TRACK_ID, fxId: 'fx-abort', bypassed: true },
                },
            ],
            {
                groupId: 'midi-fx-batch-abort',
                groupLabel: 'Aborted batch',
                source: 'manual',
                requireCompensation: true,
                shouldExecute: () =>
                    !currentMidiFx().some((fx) => fx.id === 'fx-abort' && fx.parameterValues.chance === 60),
            }
        );

        expect(aborted.status).toBe('cancelled');
        expect(currentMidiFx()).toHaveLength(1);
        expect(currentMidiFx()[0]?.id).toBe('fx-batch');
        expect(crdtMidiFx()).toEqual(currentMidiFx());
        expect(addMidiFxSpy).toHaveBeenCalledWith(TRACK_ID, 'fx-abort', 'probability');
        expect(updateMidiFxParamSpy).toHaveBeenNthCalledWith(1, TRACK_ID, 'fx-abort', 'chance', 60);
        expect(updateMidiFxParamSpy).toHaveBeenNthCalledWith(2, TRACK_ID, 'fx-abort', 'chance', 100);
        expect(removeMidiFxSpy).toHaveBeenCalledWith(TRACK_ID, 'fx-abort');
        expect(updateMidiFxBypassSpy).not.toHaveBeenCalled();
    });

    it('finalizes bare addMidiFx guards after duplicateTrack at the replay boundary and rolls back back-to-back bare adds in a compensated batch', async () => {
        registerDeviceStateCopiers();
        await executeAppAction({
            type: 'addMidiFx',
            payload: { trackId: TRACK_ID, fxType: 'arp', name: 'Arpeggiator', fxId: 'fx-source' },
        });
        flushAutomergeStorageWrites();

        const trackFromStore = (trackId: string) =>
            trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
        const trackFromCrdt = (trackId: string) => {
            const doc = getCrdtDoc<{ tracks: { tracks: Track[] } }>('root');
            return doc?.tracks.tracks.find((candidate) => candidate.id === trackId);
        };

        const { addMidiFx: addMidiFxHandler, removeMidiFx: removeMidiFxHandler } = getArrangementHandlers();
        const dupAction = {
            type: 'duplicateTrack' as const,
            payload: { trackId: TRACK_ID, targetTrackId: 'dup-track-1' },
        };
        const addAction = {
            type: 'addMidiFx' as const,
            payload: { trackId: 'dup-track-1', fxType: 'velocity' as const, name: 'Velocity', fxId: 'fx-new' },
        };

        // Plan/describe sees planned-dup-midifx-dup-track-1-0 before duplicateTrack executes
        const desc = addMidiFxHandler.describe(addAction, { actions: [dupAction, addAction], actionIndex: 1 });
        expect(desc.inverseAction).not.toBeNull();
        expect(desc.redoAction).toBeDefined();

        // Execute duplicateTrack (mints midifx-dup-...) then addMidiFx (finalizes bare expectedMidiFxIds)
        await executeAppAction(dupAction);
        expect(addMidiFxHandler.execute(addAction)).toEqual({ status: 'written' });
        flushAutomergeStorageWrites();

        const dupTrack1 = trackFromStore('dup-track-1');
        expect(dupTrack1?.midiFx).toHaveLength(2);
        const duplicatedFx = dupTrack1!.midiFx[0]!;
        const fxNew = dupTrack1!.midiFx[1]!;
        expect(duplicatedFx.id).toMatch(/^midifx-dup-/);
        expect(fxNew).toEqual({
            id: 'fx-new',
            name: 'Velocity',
            type: 'velocity',
            bypassed: false,
            parameterValues: {},
        });

        // Inverse removeMidiFx must validate and execute without AppActionConflictError
        const inverseAction = desc.inverseAction;
        if (inverseAction?.type !== 'removeMidiFx') {
            throw new Error('Expected removeMidiFx inverse');
        }
        expect(removeMidiFxHandler.validate?.(inverseAction, { actions: [inverseAction], actionIndex: 0 })).toBe(true);
        await executeAppAction(inverseAction);
        expect(trackFromStore('dup-track-1')?.midiFx).toEqual([duplicatedFx]);
        expect(trackFromCrdt('dup-track-1')?.midiFx).toEqual([duplicatedFx]);

        // Redo addMidiFx must validate and execute without AppActionConflictError
        const redoAction = desc.redoAction;
        if (redoAction?.type !== 'addMidiFx') {
            throw new Error('Expected addMidiFx redo');
        }
        expect(addMidiFxHandler.validate?.(redoAction, { actions: [redoAction], actionIndex: 0 })).toBe(true);
        await executeAppAction(redoAction);
        expect(trackFromStore('dup-track-1')?.midiFx).toEqual([duplicatedFx, fxNew]);
        expect(trackFromCrdt('dup-track-1')?.midiFx).toEqual([duplicatedFx, fxNew]);

        // Also verify a real executeAppActionBatch with requireCompensation: true where two bare addMidiFx steps
        // run back-to-back and shouldExecute aborts on step 2 (bypassMidiFx) -> clean rollback of both adds
        addMidiFxSpy.mockClear();
        updateMidiFxBypassSpy.mockClear();
        removeMidiFxSpy.mockClear();

        const aborted = await executeAppActionBatch(
            [
                {
                    type: 'addMidiFx',
                    payload: { trackId: TRACK_ID, fxType: 'velocity', name: 'Velocity', fxId: 'fx-b1' },
                },
                {
                    type: 'addMidiFx',
                    payload: { trackId: TRACK_ID, fxType: 'probability', name: 'Probability', fxId: 'fx-b2' },
                },
                {
                    type: 'bypassMidiFx',
                    payload: { trackId: TRACK_ID, fxId: 'fx-b2', bypassed: true },
                },
            ],
            {
                groupId: 'bare-adds-batch-abort',
                groupLabel: 'Aborted back-to-back bare MIDI FX adds',
                source: 'manual',
                requireCompensation: true,
                shouldExecute: () => !currentMidiFx().some((fx) => fx.id === 'fx-b2'),
            }
        );

        expect(aborted.status).toBe('cancelled');
        expect(currentMidiFx().map((fx) => fx.id)).toEqual(['fx-source']);
        expect(crdtMidiFx().map((fx) => fx.id)).toEqual(['fx-source']);
        expect(removeMidiFxSpy).toHaveBeenNthCalledWith(1, TRACK_ID, 'fx-b2');
        expect(removeMidiFxSpy).toHaveBeenNthCalledWith(2, TRACK_ID, 'fx-b1');
        expect(updateMidiFxBypassSpy).not.toHaveBeenCalled();
    });
});
