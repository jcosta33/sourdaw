import { type ReactElement } from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore, type Track } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeUserAppAction,
    redo,
    resetActionReplayAuthority,
    undo,
} from '#/modules/Command/useCases';
import { getInternalUndoSessionReplayContracts } from '#/modules/Command/useCases/getInternalUndoSessionReplayContracts';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { readAudioEngine } from '#/modules/AudioEngine/useCases';

import { useTracks } from '../../../hooks/useTracks';
import { MidiFxSection } from '../MidiFxSection';

const TRACK_ID = 'midi-fx-track';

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

describe('Mixer MIDI FX undo & session replay integration', () => {
    let addMidiFxSpy: ReturnType<typeof vi.spyOn>;
    let updateMidiFxBypassSpy: ReturnType<typeof vi.spyOn>;
    let updateMidiFxParamSpy: ReturnType<typeof vi.spyOn>;
    let removeMidiFxSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        fillCommandRegisteredPorts();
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
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setArrangementEventBus(stubArrangementEventBus);
        trackStore.set({
            tracks: [createTrack({ id: TRACK_ID, name: 'Synth Lead', kind: 'midi' })],
            selectedTrackId: TRACK_ID,
            ghostClips: [],
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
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
        expect(crdtMidiFx()).toEqual(currentMidiFx());
        expect(addMidiFxSpy).toHaveBeenCalledWith(TRACK_ID, added.id, 'arp');
        expect(screen.getByText('♪ Arpeggiator')).toBeInTheDocument();

        // 2. Transient drag preview updates AudioEngine without recording undo or CRDT truth, then commits once on release
        fireEvent.click(screen.getByText('♪ Arpeggiator'));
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

        // Validate session-replay contracts for all 4 recorded entries before undoing
        const contractsByType = new Map(
            getInternalUndoSessionReplayContracts().map((contract) => [contract.actionType, contract])
        );
        const pastEntries = undoHistoryStore.value?.past ?? [];
        expect(pastEntries).toHaveLength(4);
        for (const entry of pastEntries) {
            expect(entry.kind).toBe('action');
            if (entry.kind !== 'action') {
                continue;
            }
            const contract = contractsByType.get(entry.action.type);
            expect(contract).toBeDefined();
            expect(contract?.validateArguments(entry.action.payload)).toBe(true);
            expect(contract?.validateEntry?.(entry)).toBe(true);
        }

        // 5. Undo remove -> restores Arpeggiator with bypassed: true and rate: 0.375
        await act(async () => {
            await undo();
        });
        expect(currentMidiFx()).toEqual([
            { id: added.id, name: 'Arpeggiator', type: 'arp', bypassed: true, parameterValues: { rate: 0.375 } },
        ]);
        expect(crdtMidiFx()).toEqual(currentMidiFx());
        await vi.waitFor(() => {
            expect(screen.getByText('♪ Arpeggiator')).toBeInTheDocument();
        });

        // 6. Undo bypass -> restores bypassed: false
        await act(async () => {
            await undo();
        });
        expect(currentMidiFx()[0]?.bypassed).toBe(false);
        expect(updateMidiFxBypassSpy).toHaveBeenLastCalledWith(TRACK_ID, added.id, false);

        // 7. Undo parameter edit -> deletes previously unset 'rate' parameter
        await act(async () => {
            await undo();
        });
        expect(currentMidiFx()[0]?.parameterValues).toEqual({});
        expect(crdtMidiFx()[0]?.parameterValues).toEqual({});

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

    it('supports executeUserAppAction and executeAppAction directly with session-replay validation', async () => {
        await executeUserAppAction({
            type: 'addMidiFx',
            payload: { trackId: TRACK_ID, fxType: 'probability', name: 'Probability', fxId: 'prob-1' },
        });
        await executeAppAction({
            type: 'updateMidiFxParam',
            payload: { trackId: TRACK_ID, fxId: 'prob-1', paramId: 'chance', value: 50 },
        });
        await executeAppAction({
            type: 'updateMidiFxParam',
            payload: { trackId: TRACK_ID, fxId: 'prob-1', paramId: 'chance', value: 25 },
        });

        expect(currentMidiFx()[0]?.parameterValues).toEqual({ chance: 25 });

        const contractsByType = new Map(
            getInternalUndoSessionReplayContracts().map((contract) => [contract.actionType, contract])
        );
        for (const entry of undoHistoryStore.value?.past ?? []) {
            if (entry.kind === 'action') {
                expect(contractsByType.get(entry.action.type)?.validateEntry?.(entry)).toBe(true);
            }
        }

        await undo();
        expect(currentMidiFx()[0]?.parameterValues).toEqual({ chance: 50 });

        await undo();
        expect(currentMidiFx()[0]?.parameterValues).toEqual({});

        await undo();
        expect(currentMidiFx()).toEqual([]);
    });
});
