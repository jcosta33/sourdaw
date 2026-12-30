import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { createTrack, readUndoHistoryAudioBufferIds } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, resetActionReplayAuthority, undo } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';

import { committedLoopStationStore } from '../../../stores/committedLoopStationStore';
import { loopStationStore } from '../../../stores/loopStationStore';
import { getSessionLauncherHandlers } from '../../getSessionLauncherHandlers';
import { resetLoopStationForProject } from '../resetLoopStationForProject';
import { undoLastLayer } from '../undoLastLayer';

const firstTake = {
    id: 'slot-a',
    trackId: 'track-a',
    row: 0,
    column: 0,
    lengthBeats: 4,
    audioBufferId: 'first-take',
    layers: [{ id: 'first-take', layerIndex: 0, recordedAt: '2026-12-10T12:00:00.000Z', muted: false, volume: 1 }],
    volume: 1,
    quantize: true,
    fadeBeats: 0,
};

const readPad = () => loopStationStore.value?.slots.find((slot) => slot.id === firstTake.id);

describe('Undo on a loop that holds only its first take', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('first take undo history');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getSessionLauncherHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();

        const track = createTrack({ id: 'track-a', name: 'Drums', kind: 'audio', withoutDefaultDevice: true });
        trackStore.set({ ...defaultTrackState, tracks: [track] });
        resetLoopStationForProject();
        committedLoopStationStore.set({ slots: [firstTake] });
        loopStationStore.set({
            slots: [{ ...firstTake, state: 'stopped', loopCount: 0 }],
            sceneCount: 8,
            activeScene: 0,
            armed: false,
            syncToTransport: true,
            fixedLoopLengthBars: 0,
        });
        flushAutomergeStorageWrites();
    });

    afterEach(() => {
        resetLoopStationForProject();
        committedLoopStationStore.set({ slots: [] });
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set(defaultTrackState);
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('records the cleared take in app history, so app Undo brings it back with its audio', async () => {
        await undoLastLayer(firstTake.id);

        expect(committedLoopStationStore.value?.slots).toEqual([]);
        expect(readPad()).toMatchObject({ state: 'empty', layers: [] });
        // History owning the buffer is what keeps the take's audio from being collected.
        expect(readUndoHistoryAudioBufferIds()).toContain('first-take');

        await expect(undo()).resolves.toEqual({ headConsumed: true });

        expect(committedLoopStationStore.value?.slots).toEqual([firstTake]);
        expect(readPad()).toMatchObject({ state: 'stopped', audioBufferId: 'first-take', layers: firstTake.layers });
    });
});
