import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { createEventBus } from '#/infra/events/createEventBus';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { createTrack, getArrangementHandlers } from '#/modules/Arrangement/useCases';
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

import { bacteriaStore, getBacteriaState } from '../../../stores/bacteriaStore';
import { hydrateBacteriaPatchFromProject } from '../../hydrateBacteriaPatchFromProject';
import { captureBacteriaSnapshot } from '../captureBacteriaSnapshot';
import { drawBacteriaDriveCurveWithAudio } from '../drawBacteriaDriveCurveWithAudio';
import { resetBacteriaDriveCurveWithAudio } from '../resetBacteriaDriveCurveWithAudio';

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
    driveCurveX1: 0.21,
    driveCurveY1: -1,
    driveCurveX2: -0.21,
    driveCurveY2: 1,
};

function storedParameterValues(): Record<string, number> {
    return trackStore.value?.tracks[0]?.devices.find((device) => device.id === DEVICE_ID)?.parameterValues ?? {};
}

function sessionBand(index = 0) {
    return getBacteriaState(DEVICE_ID).patch.bands[index];
}

function undoEntries() {
    return undoHistoryStore.value?.past ?? [];
}

async function draw(curve = CURVE): Promise<void> {
    const before = undoEntries().length;
    drawBacteriaDriveCurveWithAudio(DEVICE_ID, 0, curve);
    await vi.waitFor(() => {
        expect(undoEntries().length).toBeGreaterThan(before);
    });
}

/** Undo takes back a group's actions together, and every drawing is one group. */
function undoSteps(): number {
    return new Set(undoEntries().map((entry) => entry.groupId)).size;
}

type NotificationEvents = { 'ui.notify': NotifyPayload; 'ui.confirm': ConfirmPayload; 'ui.prompt': PromptPayload };

// One bus for the whole file: `notifyUser` keeps the first bus it resolves, so a later one would hear nothing.
const notifications = createEventBus<NotificationEvents>();
const notified: NotifyPayload[] = [];
let afterNotify = (): void => {};
notifications.on('ui.notify', (payload) => {
    notified.push(payload);
    afterNotify();
});

/** The real gate that refuses every project write while the project needs repair. */
function requireProjectRepair(): void {
    agentProjectRepairStateStore.set({
        audioGraphValid: false,
        detectedRevision: 'revision-1',
        inspectionAvailable: true,
        projectInvariantsValid: false,
        rawProjectRetained: true,
        repairCandidates: [],
        status: 'repair-required',
    });
}

function seedDevice(parameterValues: Record<string, number>): void {
    const track = createTrack({ id: 'audio-1', name: 'Guitar', kind: 'audio' });
    trackStore.set({
        tracks: [
            {
                ...track,
                devices: [{ id: DEVICE_ID, name: 'Bacteria', type: 'bacteria', bypassed: false, parameterValues }],
            },
        ],
        selectedTrackId: 'audio-1',
        ghostClips: [],
    });
}

describe('drawing a Bacteria drive curve', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        setNotificationEventBus(notifications);
        notified.length = 0;
        afterNotify = () => {};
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

        seedDevice({ band0_distortionMode: 8 });
        bacteriaStore.set({});
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        bacteriaStore.set({});
        agentProjectRepairStateStore.set(null);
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
        expect(undoSteps()).toBe(1);
        expect(undoEntries()[0]?.groupLabel).toBe('Draw drive curve');

        engineWrites.length = 0;
        await undo();

        expect(storedParameterValues()).toEqual({ band0_distortionMode: 8 });
        expect(Object.fromEntries(engineWrites.map((write) => [write.paramId, write.value]))).toEqual({
            band0_driveCurveDrawn: 0,
            band0_driveCurveX1: 0.21,
            band0_driveCurveY1: -1,
            band0_driveCurveX2: -0.21,
            band0_driveCurveY2: 1,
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

    it('shows the project’s curve again, and says so, when the drawing is refused', async () => {
        hydrateBacteriaPatchFromProject(DEVICE_ID);
        requireProjectRepair();

        drawBacteriaDriveCurveWithAudio(DEVICE_ID, 0, CURVE);
        expect(sessionBand()).toMatchObject({ driveCurveDrawn: true, driveCurveX1: -0.5 });

        await vi.waitFor(() => {
            expect(sessionBand()).toMatchObject(UNDRAWN);
        });
        expect(storedParameterValues()).toEqual({ band0_distortionMode: 8 });
        expect(engineWrites).toEqual([]);
        expect(undoEntries()).toEqual([]);
        expect(notified).toHaveLength(1);
    });

    it('keeps a waiting drawing on screen, and reads back a refused one once it is written', async () => {
        const accepted = { x1: 0.1, y1: 0.2, x2: 0.3, y2: 0.4 };
        hydrateBacteriaPatchFromProject(DEVICE_ID);
        // The first drawing's refusal is announced before the second one's turn to be written.
        afterNotify = () => {
            agentProjectRepairStateStore.set(null);
        };
        requireProjectRepair();

        drawBacteriaDriveCurveWithAudio(DEVICE_ID, 0, CURVE);
        drawBacteriaDriveCurveWithAudio(DEVICE_ID, 1, accepted);
        const secondBandShownDrawn: (boolean | undefined)[] = [];
        const stopWatching = bacteriaStore.subscribe(() => {
            secondBandShownDrawn.push(sessionBand(1)?.driveCurveDrawn);
        });
        await vi.waitFor(() => {
            expect(sessionBand(0)).toMatchObject(UNDRAWN);
        });
        stopWatching();

        expect(secondBandShownDrawn).not.toContain(false);
        expect(sessionBand(1)).toMatchObject({ driveCurveDrawn: true, driveCurveX1: 0.1, driveCurveY2: 0.4 });
        expect(storedParameterValues()).toEqual({
            band0_distortionMode: 8,
            band1_driveCurveDrawn: 1,
            band1_driveCurveX1: 0.1,
            band1_driveCurveY1: 0.2,
            band1_driveCurveX2: 0.3,
            band1_driveCurveY2: 0.4,
        });
        expect(notified).toHaveLength(1);
    });

    it('ends on the earlier curve when it is drawn again before the one between is written', async () => {
        await draw();
        engineWrites.length = 0;

        drawBacteriaDriveCurveWithAudio(DEVICE_ID, 0, { ...CURVE, x1: 0.1 });
        drawBacteriaDriveCurveWithAudio(DEVICE_ID, 0, CURVE);
        await vi.waitFor(() => {
            expect(undoSteps()).toBe(3);
        });

        expect(storedParameterValues()).toEqual({ band0_distortionMode: 8, ...STORED_CURVE });
        expect(sessionBand()).toMatchObject({ driveCurveX1: -0.5 });
        expect(engineWrites).toEqual([
            { paramId: 'band0_driveCurveX1', value: 0.1 },
            { paramId: 'band0_driveCurveX1', value: -0.5 },
        ]);
    });

    it('ends on exactly the later of two curves drawn before either is written', async () => {
        await draw();
        engineWrites.length = 0;

        drawBacteriaDriveCurveWithAudio(DEVICE_ID, 0, { ...CURVE, x1: 0.1 });
        drawBacteriaDriveCurveWithAudio(DEVICE_ID, 0, { ...CURVE, y1: 0.2 });
        await vi.waitFor(() => {
            expect(undoSteps()).toBe(3);
        });

        expect(storedParameterValues()).toEqual({
            band0_distortionMode: 8,
            ...STORED_CURVE,
            band0_driveCurveY1: 0.2,
        });
        expect(sessionBand()).toMatchObject({ driveCurveX1: -0.5, driveCurveY1: 0.2 });
        expect(engineWrites).toEqual([
            { paramId: 'band0_driveCurveX1', value: 0.1 },
            { paramId: 'band0_driveCurveX1', value: -0.5 },
            { paramId: 'band0_driveCurveY1', value: 0.2 },
        ]);
    });

    it('makes one undo step for each drawing that changed something', async () => {
        drawBacteriaDriveCurveWithAudio(DEVICE_ID, 0, CURVE);
        drawBacteriaDriveCurveWithAudio(DEVICE_ID, 0, CURVE);
        drawBacteriaDriveCurveWithAudio(DEVICE_ID, 0, { ...CURVE, y2: -0.2 });
        await vi.waitFor(() => {
            expect(storedParameterValues()).toHaveProperty('band0_driveCurveY2', -0.2);
            expect(undoSteps()).toBeGreaterThan(1);
        });

        expect(undoSteps()).toBe(2);
        expect(undoEntries()).toHaveLength(6);

        await undo();

        expect(storedParameterValues()).toEqual({ band0_distortionMode: 8, ...STORED_CURVE });
    });

    it('writes only the handle numbers a later drawing moves', async () => {
        await draw();
        engineWrites.length = 0;

        await draw({ ...CURVE, y2: -0.2 });

        expect(engineWrites).toEqual([{ paramId: 'band0_driveCurveY2', value: -0.2 }]);
    });

    it('resets a drawn curve in one step, Drawn first, which undo brings back and a new drawing replaces', async () => {
        const reset = {
            band0_driveCurveDrawn: 0,
            band0_driveCurveX1: 0.21,
            band0_driveCurveY1: -1,
            band0_driveCurveX2: -0.21,
            band0_driveCurveY2: 1,
        };
        await draw();
        engineWrites.length = 0;

        resetBacteriaDriveCurveWithAudio(DEVICE_ID, 0);
        expect(sessionBand()).toMatchObject(UNDRAWN);
        await vi.waitFor(() => {
            expect(undoSteps()).toBe(2);
        });

        expect(storedParameterValues()).toEqual({ band0_distortionMode: 8, ...reset });
        expect(engineWrites).toEqual(Object.entries(reset).map(([paramId, value]) => ({ paramId, value })));
        expect(undoEntries().at(-1)?.groupLabel).toBe('Reset drive curve');
        hydrateBacteriaPatchFromProject(DEVICE_ID);
        expect(sessionBand()).toMatchObject(UNDRAWN);

        await undo();

        expect(storedParameterValues()).toEqual({ band0_distortionMode: 8, ...STORED_CURVE });
        hydrateBacteriaPatchFromProject(DEVICE_ID);
        expect(sessionBand()).toMatchObject({ driveCurveDrawn: true, driveCurveY1: 0.8 });

        await redo();
        hydrateBacteriaPatchFromProject(DEVICE_ID);
        engineWrites.length = 0;
        await draw({ x1: 0.21, y1: -0.9, x2: -0.21, y2: 1 });

        expect(engineWrites).toEqual([
            { paramId: 'band0_driveCurveY1', value: -0.9 },
            { paramId: 'band0_driveCurveDrawn', value: 1 },
        ]);
    });

    it('writes nothing, and says nothing, for a reset of a band with no drawn curve', async () => {
        hydrateBacteriaPatchFromProject(DEVICE_ID);

        resetBacteriaDriveCurveWithAudio(DEVICE_ID, 0);
        // A drawing on another band lands after anything the reset had asked for.
        drawBacteriaDriveCurveWithAudio(DEVICE_ID, 1, CURVE);
        await vi.waitFor(() => {
            expect(storedParameterValues()).toHaveProperty('band1_driveCurveDrawn', 1);
        });

        expect(Object.keys(storedParameterValues()).filter((key) => key.startsWith('band0_driveCurve'))).toEqual([]);
        expect(undoSteps()).toBe(1);
        expect(notified).toEqual([]);
    });

    it('draws from the starting handles on an undrawn band that stores a moved one', async () => {
        // What two people's edits can merge into: one reset the curve while the other moved a handle.
        seedDevice({ band0_distortionMode: 8, band0_driveCurveDrawn: 0, band0_driveCurveY1: 0.4 });
        hydrateBacteriaPatchFromProject(DEVICE_ID);
        expect(sessionBand()).toMatchObject(UNDRAWN);

        // A first edit moves one number and takes the other three from what is shown.
        const band = sessionBand();
        if (!band) {
            throw new Error('Expected the first band');
        }
        await draw({ x1: 0.5, y1: band.driveCurveY1, x2: band.driveCurveX2, y2: band.driveCurveY2 });

        expect(storedParameterValues()).toEqual({
            band0_distortionMode: 8,
            band0_driveCurveDrawn: 1,
            band0_driveCurveX1: 0.5,
            band0_driveCurveY1: -1,
            band0_driveCurveX2: -0.21,
            band0_driveCurveY2: 1,
        });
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
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => {} });
        const transition = runProjectLoadTransaction();
        expect(await transition.prepare()).toBe(true);
        expect(transition.activate()).toBe(true);
        try {
            await draw();
            flushAutomergeStorageWrites();
            bacteriaStore.set({});

            hydrateBacteriaPatchFromProject(DEVICE_ID);
            expect(sessionBand()).toMatchObject({ driveCurveDrawn: true, driveCurveX2: 0.25 });
            expect(sessionBand(1)).toMatchObject(UNDRAWN);

            captureBacteriaSnapshot(DEVICE_ID, 0);
            const corner = getBacteriaState(DEVICE_ID).patch.snapshots[0]?.paramValues ?? {};
            expect(corner).toHaveProperty('band0_drive');
            expect(Object.keys(corner).filter((key) => key.includes('driveCurve'))).toEqual([]);
        } finally {
            const cleanup = runProjectLoadTransaction();
            await cleanup.prepare();
            cleanup.abandon();
        }
    });
});
