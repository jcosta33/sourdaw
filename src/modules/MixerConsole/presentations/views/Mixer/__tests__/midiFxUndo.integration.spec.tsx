import { type ReactElement } from 'react';

import * as Automerge from '@automerge/automerge';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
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
import { MidiFxSection } from '../MidiFxSection';

const TRACK_ID = 'midi-fx-track';
const PROJECT_ID = 'midi-fx-session-undo-project';
const UNDO_SESSION_KEY = 'sourdaw-undo-session';

const stubArrangementEventBus: Parameters<typeof setArrangementEventBus>[0] = {
    emit: () => Promise.resolve(),
};

const MidiFxHarness = (): ReactElement => {
    const { tracks } = useTracks();
    const track = tracks.find((candidate) => candidate.id === TRACK_ID);
    return track ? <MidiFxSection track={track} /> : <div />;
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
        trackStore.set({
            tracks: [createTrack({ id: TRACK_ID, name: 'Synth Lead', kind: 'midi' })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        vi.restoreAllMocks();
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
        fireEvent.click(screen.getByText('+ add fx'));
        fireEvent.click(screen.getByText('+ Arpeggiator'));

        await vi.waitFor(() => {
            expect(currentMidiFx()).toHaveLength(1);
        });
        const added = currentMidiFx()[0]!;
        expect(added).toMatchObject({ name: 'Arpeggiator', type: 'arp', bypassed: false, parameterValues: {} });
        expect(added.id).toMatch(/^midi-fx-command-/);
        expect(crdtMidiFx()).toEqual(currentMidiFx());
        expect(addMidiFxSpy).toHaveBeenCalledWith(TRACK_ID, added.id, 'arp');
        expect(screen.getByText('♪ Arpeggiator')).toBeInTheDocument();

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

        // 3. Toggle bypass from the UI row button
        fireEvent.click(screen.getByRole('button', { name: 'Bypass Arpeggiator' }));
        await vi.waitFor(() => {
            expect(currentMidiFx()[0]?.bypassed).toBe(true);
        });
        expect(crdtMidiFx()[0]?.bypassed).toBe(true);
        expect(updateMidiFxBypassSpy).toHaveBeenCalledWith(TRACK_ID, added.id, true);
        expect(screen.getByRole('button', { name: 'Enable Arpeggiator' })).toHaveAttribute('aria-pressed', 'true');

        // 4. Remove from the UI row button
        fireEvent.click(screen.getByRole('button', { name: 'Remove Arpeggiator' }));
        await vi.waitFor(() => {
            expect(currentMidiFx()).toHaveLength(0);
        });
        expect(crdtMidiFx()).toEqual([]);
        expect(removeMidiFxSpy).toHaveBeenCalledWith(TRACK_ID, added.id);
        expect(screen.queryByText('♪ Arpeggiator')).not.toBeInTheDocument();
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
            expect(screen.getByText('♪ Arpeggiator')).toBeInTheDocument();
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
            expect(screen.queryByText('♪ Arpeggiator')).not.toBeInTheDocument();
        });

        // 9. Redo all 4 steps back to removed state
        await act(async () => {
            await redo();
        });
        expect(currentMidiFx()).toHaveLength(1);
        await act(async () => {
            await redo();
        });
        expect(currentMidiFx()[0]?.parameterValues).toEqual({ rate: 0.375 });
        await act(async () => {
            await redo();
        });
        expect(currentMidiFx()[0]?.bypassed).toBe(true);
        await act(async () => {
            await redo();
        });
        expect(currentMidiFx()).toEqual([]);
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
        expect(currentMidiFx()).toEqual([
            { id: 'fx-reload', name: 'Arpeggiator', type: 'arp', bypassed: true, parameterValues: { rate: 0.5 } },
        ]);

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
        ]);
        expect(currentMidiFx()).toEqual([
            { id: 'fx-reload', name: 'Arpeggiator', type: 'arp', bypassed: true, parameterValues: { rate: 0.5 } },
        ]);

        // Undo all 3 restored steps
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

        // Redo all 3 restored steps
        await redo();
        expect(currentMidiFx()).toHaveLength(1);
        expect(addMidiFxSpy).toHaveBeenLastCalledWith(TRACK_ID, 'fx-reload', 'arp');

        await redo();
        expect(currentMidiFx()[0]?.parameterValues).toEqual({ rate: 0.5 });
        expect(updateMidiFxParamSpy).toHaveBeenLastCalledWith(TRACK_ID, 'fx-reload', 'rate', 0.5);

        await redo();
        expect(currentMidiFx()[0]?.bypassed).toBe(true);
        expect(updateMidiFxBypassSpy).toHaveBeenLastCalledWith(TRACK_ID, 'fx-reload', true);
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

        // Direct guarded actions against diverged state throw AppActionConflictError and write nothing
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
        expect(updateMidiFxParamSpy).not.toHaveBeenCalled();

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

        // Now verify abort compensation when a subsequent action fails inside a compensated batch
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
                    type: 'updateMidiFxParam',
                    payload: {
                        trackId: TRACK_ID,
                        fxId: 'missing-fx',
                        paramId: 'chance',
                        value: 10,
                    },
                },
            ],
            {
                groupId: 'midi-fx-batch-abort',
                groupLabel: 'Aborted batch',
                source: 'manual',
                requireCompensation: true,
            }
        );

        expect(aborted.status).toBe('conflicted');
        expect(currentMidiFx()).toHaveLength(1);
        expect(currentMidiFx()[0]?.id).toBe('fx-batch');
        expect(crdtMidiFx()).toEqual(currentMidiFx());
    });
});
