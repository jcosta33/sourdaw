import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';

import { bacteriaStore, getBacteriaState } from '../../../stores/bacteriaStore';
import { hydrateBacteriaPatchFromProject } from '../../hydrateBacteriaPatchFromProject';
import { captureBacteriaSnapshot } from '../captureBacteriaSnapshot';
import { drawBacteriaDriveCurveWithAudio } from '../drawBacteriaDriveCurveWithAudio';

const engineWrites: { paramId: string; value: number }[] = [];

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam: (_trackId: string, _deviceId: string, paramId: string, value: number) => {
        engineWrites.push({ paramId, value });
    },
}));

const DEVICE_ID = 'bacteria-1';
const CURVE = { x1: -0.5, y1: 0.8, x2: 0.25, y2: 0.9 };
const STORED_CURVE = {
    band0_driveCurveDrawn: 1,
    band0_driveCurveX1: -0.5,
    band0_driveCurveY1: 0.8,
    band0_driveCurveX2: 0.25,
    band0_driveCurveY2: 0.9,
};
const UNDRAWN = {
    driveCurveDrawn: false,
    driveCurveX1: -0.33,
    driveCurveY1: -0.33,
    driveCurveX2: 0.33,
    driveCurveY2: 0.33,
};

function storedParameterValues(): Record<string, number> {
    return trackStore.value?.tracks[0]?.devices.find((device) => device.id === DEVICE_ID)?.parameterValues ?? {};
}

function sessionBand(index = 0) {
    return getBacteriaState(DEVICE_ID).patch.bands[index];
}

function undoEntries() {
    return undoStore.value?.past ?? [];
}

async function draw(curve = CURVE): Promise<void> {
    const before = undoEntries().length;
    drawBacteriaDriveCurveWithAudio(DEVICE_ID, 0, curve);
    await vi.waitFor(() => {
        expect(undoEntries().length).toBeGreaterThan(before);
    });
}

describe('drawing a Bacteria drive curve', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        engineWrites.length = 0;
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('bacteria drive curve');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' }),
            clear: () => undefined,
        });

        const track = createTrack({ id: 'audio-1', name: 'Guitar', kind: 'audio' });
        trackStore.set({
            tracks: [
                {
                    ...track,
                    devices: [
                        {
                            id: DEVICE_ID,
                            name: 'Bacteria',
                            type: 'bacteria',
                            bypassed: false,
                            parameterValues: { band0_distortionMode: 8 },
                        },
                    ],
                },
            ],
            selectedTrackId: 'audio-1',
            ghostClips: [],
        });
        bacteriaStore.set({});
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        bacteriaStore.set({});
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it('writes five values in one step, which undo removes and redo restores', async () => {
        await draw();

        expect(storedParameterValues()).toEqual({ band0_distortionMode: 8, ...STORED_CURVE });
        expect(Object.fromEntries(engineWrites.map((write) => [write.paramId, write.value]))).toEqual(STORED_CURVE);
        expect(engineWrites.at(-1)?.paramId).toBe('band0_driveCurveDrawn');
        expect(sessionBand()).toMatchObject({ driveCurveDrawn: true, driveCurveY1: 0.8 });
        expect(undoEntries()).toHaveLength(5);
        expect(new Set(undoEntries().map((entry) => entry.groupId)).size).toBe(1);
        expect(undoEntries()[0]?.groupLabel).toBe('Draw drive curve');

        engineWrites.length = 0;
        await undo();

        expect(storedParameterValues()).toEqual({ band0_distortionMode: 8 });
        expect(Object.fromEntries(engineWrites.map((write) => [write.paramId, write.value]))).toEqual({
            band0_driveCurveDrawn: 0,
            band0_driveCurveX1: -0.33,
            band0_driveCurveY1: -0.33,
            band0_driveCurveX2: 0.33,
            band0_driveCurveY2: 0.33,
        });
        hydrateBacteriaPatchFromProject(DEVICE_ID);
        expect(sessionBand()).toMatchObject(UNDRAWN);

        engineWrites.length = 0;
        await redo();

        expect(storedParameterValues()).toEqual({ band0_distortionMode: 8, ...STORED_CURVE });
        expect(Object.fromEntries(engineWrites.map((write) => [write.paramId, write.value]))).toEqual(STORED_CURVE);
        hydrateBacteriaPatchFromProject(DEVICE_ID);
        expect(sessionBand()).toMatchObject({ driveCurveDrawn: true, driveCurveX1: -0.5, driveCurveY2: 0.9 });
    });

    it('writes only the handle numbers a later drawing moves', async () => {
        await draw();
        engineWrites.length = 0;

        await draw({ ...CURVE, y2: -0.2 });

        expect(engineWrites).toEqual([{ paramId: 'band0_driveCurveY2', value: -0.2 }]);
    });

    it('clamps handles to the curve’s range', async () => {
        await draw({ x1: -3, y1: 2, x2: 0.25, y2: 0.9 });

        expect(storedParameterValues()).toMatchObject({ band0_driveCurveX1: -1, band0_driveCurveY1: 1 });
    });

    it('refuses a band the device does not have', () => {
        drawBacteriaDriveCurveWithAudio(DEVICE_ID, 6, CURVE);

        expect(storedParameterValues()).toEqual({ band0_distortionMode: 8 });
        expect(engineWrites).toEqual([]);
    });

    it('shows a reopened project’s curve, and leaves it out of a morph corner', async () => {
        await draw();
        bacteriaStore.set({});

        hydrateBacteriaPatchFromProject(DEVICE_ID);
        expect(sessionBand()).toMatchObject({ driveCurveDrawn: true, driveCurveX2: 0.25 });
        expect(sessionBand(1)).toMatchObject(UNDRAWN);

        captureBacteriaSnapshot(DEVICE_ID, 0);
        const corner = getBacteriaState(DEVICE_ID).patch.snapshots[0]?.paramValues ?? {};
        expect(corner).toHaveProperty('band0_drive');
        expect(Object.keys(corner).filter((key) => key.includes('driveCurve'))).toEqual([]);
    });
});
