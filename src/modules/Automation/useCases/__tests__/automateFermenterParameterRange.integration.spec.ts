import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { type Device, trackStore } from '#/modules/Arrangement/stores';
import {
    createTrack,
    getAutomationParameterRange,
    getAutomationParameterUnavailableReason,
    setArrangementEventBus,
} from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, redo, undo } from '#/modules/Command/useCases';
import { readFermenterEngineParameterValues } from '#/modules/Fermenter/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';

import { automationStore } from '../../stores/automationStore';
import { setAutomationParameterRangeResolver } from '../automation/automationParameterRangeDependencies';
import { getAutomationValueAtBeat } from '../automation/getAutomationValueAtBeat';
import { getAutomationHandlers } from '../getAutomationHandlers';

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

registerDeviceEnginePorts();

const TRACK_ID = 'range-synth-track';
const DEVICE_ID = 'range-fermenter';
const PARAMETER_ID = `${DEVICE_ID}:filterCutoff`;

function snapshot(): NonNullable<Device['deviceState']> {
    return {
        version: 1,
        data: {
            patch: {
                ...readFermenterEngineParameterValues({}),
                version: 1,
                name: 'Range anchor',
                macros: Array(8).fill(0.5),
                filterCutoff: 1200,
            },
        },
    };
}

function seed(device: Device): void {
    trackStore.set({
        tracks: [
            {
                ...createTrack({ id: TRACK_ID, name: 'Range synth', kind: 'midi', withoutDefaultDevice: true }),
                devices: [device],
            },
        ],
        selectedTrackId: null,
    });
    automationStore.set({ lanes: [] });
    flushAutomergeStorageWrites();
}

function fermenter(overrides: Partial<Device> = {}): Device {
    return {
        id: DEVICE_ID,
        name: 'Fermenter',
        type: 'fermenter',
        bypassed: false,
        parameterValues: {},
        ...overrides,
    };
}

function writeRange(): ReturnType<typeof executeAppAction> {
    return executeAppAction({
        type: 'automateParameterRange',
        payload: {
            trackId: TRACK_ID,
            parameterId: PARAMETER_ID,
            range: { startBeat: 4, endBeat: 12 },
            value: 300,
            rampIn: 1,
            rampOut: 1,
        },
    });
}

describe('Fermenter range anchors through Command', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        fillAudioEngineToken();
        const documentState: Record<string, unknown> = {};
        configureAutomergeStoragePort({
            getDoc: () => documentState,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => changeFn(documentState),
        });
        clearHandlerRegistry();
        registerHandlerMap(getAutomationHandlers());
        setArrangementEventBus({ emit: () => Promise.resolve() });
        clearUndoHistory();
        setAutomationParameterRangeResolver(getAutomationParameterRange, getAutomationParameterUnavailableReason);
        projectStore.set(structuredClone(defaultProjectStoreState));
    });

    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
        automationStore.set({ lanes: [] });
        trackStore.set({ tracks: [], selectedTrackId: null });
        configureAutomergeStoragePort(null);
    });

    it.each([
        { name: 'sparse panel default', device: fermenter(), anchor: 5000 },
        { name: 'whole snapshot', device: fermenter({ deviceState: snapshot() }), anchor: 1200 },
        {
            name: 'persisted override over snapshot',
            device: fermenter({ deviceState: snapshot(), parameterValues: { filterCutoff: 700 } }),
            anchor: 700,
        },
    ])('preserves the $name outside the range and through Undo/Redo', async ({ device, anchor }) => {
        seed(device);
        const deviceBefore = structuredClone(trackStore.value?.tracks[0]?.devices[0]);

        await writeRange();

        const lane = automationStore.value?.lanes.find((candidate) => candidate.parameterId === PARAMETER_ID);
        if (!lane) {
            throw new Error('Expected the range command to create its parameter lane');
        }
        expect(lane.points.map(({ beat, value }) => ({ beat, value }))).toEqual([
            { beat: 4, value: anchor },
            { beat: 5, value: 300 },
            { beat: 11, value: 300 },
            { beat: 12, value: anchor },
        ]);
        expect(getAutomationValueAtBeat(lane.id, 0)).toBe(anchor);
        expect(getAutomationValueAtBeat(lane.id, 16)).toBe(anchor);
        expect(undoStore.value?.past).toHaveLength(1);
        expect(trackStore.value?.tracks[0]?.devices[0]).toEqual(deviceBefore);

        await undo();
        expect(automationStore.value?.lanes).toEqual([]);
        expect(trackStore.value?.tracks[0]?.devices[0]).toEqual(deviceBefore);

        await redo();
        expect(automationStore.value?.lanes).toEqual([lane]);
        expect(trackStore.value?.tracks[0]?.devices[0]).toEqual(deviceBefore);
    });

    it.each<{ name: string; deviceState: NonNullable<Device['deviceState']> }>([
        { name: 'malformed version 1', deviceState: { version: 1, data: { patch: {} } } },
        { name: 'unsupported version 99', deviceState: { version: 99, data: {} } },
    ])('refuses a $name snapshot despite a finite stored cutoff', async ({ deviceState }) => {
        seed(fermenter({ deviceState, parameterValues: { filterCutoff: 700 } }));
        const tracksBefore = structuredClone(trackStore.value);

        await expect(writeRange()).rejects.toThrow(
            'Action conflicts with current project state: automateParameterRange'
        );

        expect(automationStore.value?.lanes).toEqual([]);
        expect(trackStore.value).toEqual(tracksBefore);
        expect(undoStore.value?.past ?? []).toHaveLength(0);
    });

    it('keeps an ordinary Distortion parameter anchored to its stored value', async () => {
        const parameterId = 'range-distortion:dist-drive';
        seed({
            id: 'range-distortion',
            name: 'Distortion',
            type: 'builtin-distortion',
            bypassed: false,
            parameterValues: { 'dist-drive': 20 },
        });

        await executeAppAction({
            type: 'automateParameterRange',
            payload: {
                trackId: TRACK_ID,
                parameterId,
                range: { startBeat: 4, endBeat: 12 },
                value: 40,
                rampIn: 1,
                rampOut: 1,
            },
        });

        const lane = automationStore.value?.lanes.find((candidate) => candidate.parameterId === parameterId);
        expect(lane?.points.map(({ beat, value }) => ({ beat, value }))).toEqual([
            { beat: 4, value: 20 },
            { beat: 5, value: 40 },
            { beat: 11, value: 40 },
            { beat: 12, value: 20 },
        ]);
    });
});
