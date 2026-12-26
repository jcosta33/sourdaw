import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { getAudioRenderingHandlers } from '#/modules/AudioRendering/useCases';
import { getAutomationHandlers } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    isAppActionCommittedError,
    reconcileSessionUndoForProject,
    redo,
    registerProductionCommandHandlers,
    undo,
} from '#/modules/Command/useCases';
import {
    captureDurableDocumentWitness,
    createCrdtDoc,
    getCrdtDoc,
    getDrumPreviewBranchHandlers,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { getChordTrackHandlers, getMidiGrooveHandlers, getMidiNoteTransformHandlers } from '#/modules/MIDI/useCases';
import { getProjectHandlers } from '#/modules/Project/useCases';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { getYeastHandlers } from '#/modules/Yeast/useCases';

import { createTrack, type Track } from '../../../models/Track';
import { trackStore } from '../../../stores/trackStore';
import { setArrangementEventBus } from '../../../useCases/arrangementEventBus';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

registerDeviceEnginePorts();

const UNDO_SESSION_KEY = 'sourdaw-undo-session';
const PROJECT_ID = 'project-5693';
const TRACK_ID = 'track-comp';
const DEVICE_ID = 'comp-1';
const OTHER_DEVICE_ID = 'comp-2';
const STORED_PARAMS = { 'comp-threshold': -20, 'comp-ratio': 4 };

type RootDocument = { tracks?: { tracks: Track[] } };

type StoredMirror = {
    projectId: string;
    witness: string;
    past: Record<string, unknown>[];
    future: Record<string, unknown>[];
};

function documentParams(): Record<string, number> | undefined {
    return getCrdtDoc<RootDocument>('root')?.tracks?.tracks[0]?.devices.find((device) => device.id === DEVICE_ID)
        ?.parameterValues;
}

function projectedParams(): Record<string, number> | undefined {
    return trackStore.value?.tracks[0]?.devices.find((device) => device.id === DEVICE_ID)?.parameterValues;
}

async function waitForPersistedSessionMirror(): Promise<void> {
    await vi.waitFor(() => {
        expect(sessionStorage.getItem(UNDO_SESSION_KEY)).not.toBeNull();
    });
}

async function commit(action: Parameters<typeof executeAppAction>[0]): Promise<void> {
    try {
        await executeAppAction(action);
    } catch (error) {
        if (!isAppActionCommittedError(error)) {
            throw error;
        }
    }
}

function hydrateProductionContracts(deferSessionRestore = false): void {
    clearHandlerRegistry();
    registerProductionCommandHandlers(
        [
            getArrangementHandlers(),
            getAudioRenderingHandlers(),
            getAutomationHandlers(),
            getDrumPreviewBranchHandlers({ canMutateBranchMetadata: () => true }),
            getChordTrackHandlers(),
            getMidiNoteTransformHandlers(),
            getMidiGrooveHandlers(),
            getProjectHandlers(),
            getTransportHandlers(),
            getYeastHandlers(),
        ],
        { deferSessionRestore }
    );
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRecordArray(value: unknown): value is Record<string, unknown>[] {
    return Array.isArray(value) && value.every(isRecord);
}

function readStoredMirror(): StoredMirror {
    const raw = sessionStorage.getItem(UNDO_SESSION_KEY);
    if (raw === null) {
        throw new Error('Expected persisted undo session mirror');
    }
    const parsed: unknown = JSON.parse(raw);
    if (
        !isRecord(parsed) ||
        typeof parsed.projectId !== 'string' ||
        typeof parsed.witness !== 'string' ||
        !isRecordArray(parsed.past) ||
        !isRecordArray(parsed.future)
    ) {
        throw new Error('Expected valid persisted undo session mirror shape');
    }
    return {
        projectId: parsed.projectId,
        witness: parsed.witness,
        past: parsed.past,
        future: parsed.future,
    };
}

function cloneFirstPastEntry(mirror: StoredMirror): Record<string, unknown> {
    const first = mirror.past[0];
    if (!first) {
        throw new Error('Expected at least one persisted past undo entry');
    }
    return structuredClone(first);
}

function hydrateWithProductionContract(mirror: StoredMirror): void {
    sessionStorage.setItem(UNDO_SESSION_KEY, JSON.stringify(mirror));
    hydrateProductionContracts(false);
    reconcileSessionUndoForProject({ projectId: mirror.projectId, captureWitness: captureDurableDocumentWitness });
}

beforeEach(() => {
    sessionStorage.clear();
    fillActionDispatchRegisteredPorts();
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority(PROJECT_ID);
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    hydrateProductionContracts(false);
    setArrangementEventBus({ emit: () => Promise.resolve() });
    clearUndoHistory();
    const track = createTrack({ id: TRACK_ID, name: 'Dynamics', kind: 'bus' });
    trackStore.set({
        tracks: [
            {
                ...track,
                devices: [
                    {
                        id: DEVICE_ID,
                        name: 'Compressor',
                        type: 'builtin-compressor',
                        bypassed: false,
                        parameterValues: structuredClone(STORED_PARAMS),
                    },
                ],
            },
        ],
        selectedTrackId: null,
        ghostClips: [],
    });
    flushAutomergeStorageWrites();
    trackStore.hydrate();
    reconcileSessionUndoForProject({ projectId: PROJECT_ID, captureWitness: captureDurableDocumentWitness });
});

afterEach(() => {
    clearUndoHistory();
    clearHandlerRegistry();
    configureAutomergeStoragePort(null);
    removeCrdtDoc('root');
    sessionStorage.clear();
});

describe('setDeviceParameter session hydration', () => {
    it('rejects a forged comp-ratio inverseAction paired with a comp-threshold edit (#5693)', async () => {
        await commit({
            type: 'setDeviceParameter',
            payload: { deviceId: DEVICE_ID, paramId: 'comp-threshold', value: -45 },
        });
        await waitForPersistedSessionMirror();
        expect(documentParams()).toEqual({ 'comp-threshold': -45, 'comp-ratio': 4 });

        const mirror = readStoredMirror();
        expect(mirror.past).toHaveLength(1);
        const forgedEntry = cloneFirstPastEntry(mirror);
        forgedEntry.inverseAction = {
            type: 'setDeviceParameter',
            payload: {
                deviceId: DEVICE_ID,
                paramId: 'comp-ratio',
                value: 20,
                expectedTrackId: TRACK_ID,
                expectedDeviceType: 'builtin-compressor',
                expectedDeviceIds: [DEVICE_ID],
                expectedValue: 4,
                expectedValuePresent: true,
                expectedTrackFrozen: false,
            },
        };
        hydrateWithProductionContract({ ...mirror, past: [forgedEntry] });

        expect(undoStore.value?.past).toEqual([]);
        await undo();

        expect(documentParams()).toEqual({ 'comp-threshold': -45, 'comp-ratio': 4 });
        expect(projectedParams()).toEqual({ 'comp-threshold': -45, 'comp-ratio': 4, 'comp-auto-makeup': 1 });
    });

    it.each(['inverseAction', 'redoAction'] as const)(
        'rejects a persisted entry with wrong deviceId in %s',
        async (leg) => {
            await commit({
                type: 'setDeviceParameter',
                payload: { deviceId: DEVICE_ID, paramId: 'comp-threshold', value: -45 },
            });
            await waitForPersistedSessionMirror();

            const mirror = readStoredMirror();
            const forgedEntry = cloneFirstPastEntry(mirror);
            const legValue = forgedEntry[leg] as { payload: Record<string, unknown> };
            legValue.payload.deviceId = OTHER_DEVICE_ID;
            legValue.payload.expectedDeviceIds = [OTHER_DEVICE_ID];

            hydrateWithProductionContract({ ...mirror, past: [forgedEntry] });

            expect(undoStore.value?.past).toEqual([]);
        }
    );

    it('rejects a persisted entry with wrong paramId in redoAction', async () => {
        await commit({
            type: 'setDeviceParameter',
            payload: { deviceId: DEVICE_ID, paramId: 'comp-threshold', value: -45 },
        });
        await waitForPersistedSessionMirror();

        const mirror = readStoredMirror();
        const forgedEntry = cloneFirstPastEntry(mirror);
        const redoLeg = forgedEntry.redoAction as { payload: Record<string, unknown> };
        redoLeg.payload.paramId = 'comp-ratio';
        redoLeg.payload.value = 20;
        redoLeg.payload.expectedValue = 4;

        hydrateWithProductionContract({ ...mirror, past: [forgedEntry] });

        expect(undoStore.value?.past).toEqual([]);
    });

    it('rejects inconsistent absent-restore and wrong expectedValue during hydration', async () => {
        // Stored compressor without comp-auto-makeup projects it as 1 (ADR 0064), so setting 0 is a real edit.
        await commit({
            type: 'setDeviceParameter',
            payload: { deviceId: DEVICE_ID, paramId: 'comp-auto-makeup', value: 0 },
        });
        await waitForPersistedSessionMirror();

        const mirror = readStoredMirror();
        const absentMismatch = cloneFirstPastEntry(mirror);
        const absentInverseLeg = absentMismatch.inverseAction as { payload: Record<string, unknown> };
        absentInverseLeg.payload.deleteParameter = true;
        const redoLeg = absentMismatch.redoAction as { payload: Record<string, unknown> };
        redoLeg.payload.expectedValuePresent = true;
        redoLeg.payload.expectedValue = 1;

        hydrateWithProductionContract({ ...mirror, past: [absentMismatch] });
        expect(undoStore.value?.past).toEqual([]);

        const wrongExpected = cloneFirstPastEntry(mirror);
        const inverseLeg = wrongExpected.inverseAction as { payload: Record<string, unknown> };
        inverseLeg.payload.expectedValue = 1;

        hydrateWithProductionContract({ ...mirror, past: [wrongExpected] });
        expect(undoStore.value?.past).toEqual([]);
    });

    it('hydrates and replays a legitimate guarded edit through undo and redo', async () => {
        await commit({
            type: 'setDeviceParameter',
            payload: { deviceId: DEVICE_ID, paramId: 'comp-threshold', value: -45 },
        });
        await waitForPersistedSessionMirror();

        const mirror = readStoredMirror();
        hydrateWithProductionContract(mirror);
        expect(undoStore.value?.past).toHaveLength(1);

        await undo();
        expect(documentParams()).toEqual({ 'comp-threshold': -20, 'comp-ratio': 4 });
        expect(projectedParams()).toEqual({ 'comp-threshold': -20, 'comp-ratio': 4, 'comp-auto-makeup': 1 });

        await redo();
        expect(documentParams()).toEqual({ 'comp-threshold': -45, 'comp-ratio': 4 });
        expect(projectedParams()).toEqual({ 'comp-threshold': -45, 'comp-ratio': 4, 'comp-auto-makeup': 1 });
    });

    it('hydrates and replays a legitimate absent-parameter edit removing then rewriting the key', async () => {
        await commit({
            type: 'setDeviceParameter',
            payload: { deviceId: DEVICE_ID, paramId: 'comp-auto-makeup', value: 0 },
        });
        await waitForPersistedSessionMirror();
        expect(Object.hasOwn(documentParams() ?? {}, 'comp-auto-makeup')).toBe(true);

        const mirror = readStoredMirror();
        hydrateWithProductionContract(mirror);
        expect(undoStore.value?.past).toHaveLength(1);

        await undo();
        expect(Object.hasOwn(documentParams() ?? {}, 'comp-auto-makeup')).toBe(false);

        await redo();
        expect(documentParams()?.['comp-auto-makeup']).toBe(0);
    });

    it('hydrates and replays a legitimate legacy unguarded entry and missing redoAction', async () => {
        await commit({
            type: 'setDeviceParameter',
            payload: { deviceId: DEVICE_ID, paramId: 'comp-threshold', value: -45 },
        });
        await waitForPersistedSessionMirror();

        const mirror = readStoredMirror();
        const legacyEntry: Record<string, unknown> = {
            ...cloneFirstPastEntry(mirror),
            action: {
                type: 'setDeviceParameter',
                payload: { deviceId: DEVICE_ID, paramId: 'comp-threshold', value: -45 },
            },
            inverseAction: {
                type: 'setDeviceParameter',
                payload: { deviceId: DEVICE_ID, paramId: 'comp-threshold', value: -20 },
            },
        };
        delete legacyEntry.redoAction;
        delete legacyEntry.redoActionOperationVersion;

        hydrateWithProductionContract({ ...mirror, past: [legacyEntry] });
        expect(undoStore.value?.past).toHaveLength(1);

        await undo();
        expect(documentParams()).toEqual({ 'comp-threshold': -20, 'comp-ratio': 4 });
        expect(projectedParams()).toEqual({ 'comp-threshold': -20, 'comp-ratio': 4, 'comp-auto-makeup': 1 });
    });
});

describe('session hydration of a write that sets other parameters along', () => {
    const PLACED = { amount: 50, threshold: -18, ratio: 4 };
    const TURNED = { amount: 90, threshold: -36.5, ratio: 2 + 6 * 0.9 };

    async function turnAmountAndReadMirror(): Promise<StoredMirror> {
        const track = createTrack({ id: TRACK_ID, name: 'Dynamics', kind: 'bus' });
        const device = { id: DEVICE_ID, name: 'Gluten', type: 'gluten', bypassed: false, parameterValues: PLACED };
        trackStore.set({
            tracks: [{ ...track, devices: [structuredClone(device)] }],
            selectedTrackId: null,
            ghostClips: [],
        });
        flushAutomergeStorageWrites();
        await commit({ type: 'setDeviceParameter', payload: { deviceId: DEVICE_ID, paramId: 'amount', value: 90 } });
        await waitForPersistedSessionMirror();
        return readStoredMirror();
    }

    it('undoes and redoes all three values from the reloaded history', async () => {
        hydrateWithProductionContract(await turnAmountAndReadMirror());
        expect(undoStore.value?.past).toHaveLength(1);

        await undo();
        expect(documentParams()).toEqual(PLACED);

        await redo();
        expect(documentParams()).toEqual(TURNED);
    });

    it('keeps the saved values when the reloaded history predates them', async () => {
        const mirror = await turnAmountAndReadMirror();
        const entry = cloneFirstPastEntry(mirror);
        for (const leg of ['inverseAction', 'redoAction']) {
            delete (entry[leg] as { payload: Record<string, unknown> }).payload.linkedValues;
        }
        hydrateWithProductionContract({ ...mirror, past: [entry] });
        expect(undoStore.value?.past).toHaveLength(1);

        await undo();
        expect(documentParams()).toEqual({ ...TURNED, amount: 50 });

        await redo();
        expect(documentParams()).toEqual(TURNED);
    });
});
