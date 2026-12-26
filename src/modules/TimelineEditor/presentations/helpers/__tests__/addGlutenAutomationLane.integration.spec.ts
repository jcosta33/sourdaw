import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { defaultTrackState, sanitizeTrackSnapshot, trackStore } from '#/modules/Arrangement/stores';
import {
    getArrangementHandlers,
    getAutomationParameterRange,
    getAutomationParameterUnavailableReason,
} from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { getAutomationHandlers, setAutomationParameterRangeResolver } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap } from '#/modules/Command/stores';
import {
    captureUndoHistory,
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

import { addAutomationLaneWithBaseValue } from '../addBuiltinAutomationLane';

// Adding a lane seeds a parameter the project saves no value for. The seed has
// to be what plays already, and may not move the values Amount sets along.

const engineWrites: [string, number][] = [];

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam: (_trackId: string, _deviceId: string, paramId: string, value: number) => {
        engineWrites.push([paramId, value]);
    },
}));

const notices: string[] = [];

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: (message: string) => {
        notices.push(message);
    },
}));

const DEVICE_ID = 'gluten-1';

function placeSaved(parameterValues: Record<string, number>): void {
    trackStore.set({
        ...defaultTrackState,
        tracks: sanitizeTrackSnapshot({
            tracks: [
                {
                    id: 'bus-1',
                    name: 'Drum Bus',
                    kind: 'bus',
                    devices: [{ id: DEVICE_ID, name: 'Gluten', type: 'gluten', bypassed: false, parameterValues }],
                },
            ],
        }).tracks,
    });
}

function saved(): Record<string, number> | undefined {
    return trackStore.value?.tracks[0]?.devices[0]?.parameterValues;
}

async function addLane(paramId: string): Promise<void> {
    addAutomationLaneWithBaseValue('bus-1', `${DEVICE_ID}:${paramId}`, paramId);
    await vi.waitFor(() => {
        expect(notices).toEqual([]);
        expect(automationStore.value?.lanes).toHaveLength(1);
        expect(captureUndoHistory().past).not.toHaveLength(0);
    });
}

/** Whether each recorded parameter write would be kept when the undo history is reloaded. */
function historyReloads(): boolean[] {
    const handler = getArrangementHandlers().setDeviceParameter;
    return captureUndoHistory().past.flatMap((entry) => {
        if (entry.kind === 'callback' || entry.action.type !== 'setDeviceParameter') {
            return [];
        }
        return [handler.validateSessionEntry?.(entry) === true];
    });
}

describe('adding an automation lane to a Gluten that saves only some of Amount, Threshold and Ratio', () => {
    beforeEach(() => {
        engineWrites.length = 0;
        notices.length = 0;
        fillCommandRegisteredPorts();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('gluten automation lane');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        setAutomationParameterRangeResolver(getAutomationParameterRange, getAutomationParameterUnavailableReason);
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getAutomationHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort({
            record: () => [],
            markReverted: () => ({ status: 'unavailable' as const }),
            clear: () => undefined,
        });
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        automationStore.set({ lanes: [] });
    });

    afterEach(() => {
        clearUndoHistory();
        clearHandlerRegistry();
        trackStore.set({ ...defaultTrackState, tracks: [] });
        automationStore.set({ lanes: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it.each<{
        case: string;
        paramId: string;
        before: Record<string, number>;
        after: Record<string, number>;
    }>([
        {
            case: 'a Threshold lane seeds what the saved Amount sets',
            paramId: 'threshold',
            before: { amount: 90 },
            after: { amount: 90, threshold: -36.5 },
        },
        {
            case: 'a Ratio lane seeds what the saved Amount sets',
            paramId: 'ratio',
            before: { amount: 90 },
            after: { amount: 90, ratio: 2 + 6 * 0.9 },
        },
        {
            case: 'an Amount lane leaves the saved Threshold and Ratio',
            paramId: 'amount',
            before: { threshold: -30, ratio: 3 },
            after: { amount: 50, threshold: -30, ratio: 3 },
        },
        {
            case: 'an Amount lane saves the Threshold and Ratio that play when none are saved',
            paramId: 'amount',
            before: {},
            after: { amount: 50, threshold: -18, ratio: 4 },
        },
    ])('$case, through undo and redo', async ({ paramId, before, after }) => {
        placeSaved(before);

        await addLane(paramId);
        expect(saved()).toEqual(after);
        expect(historyReloads()).toEqual([true]);

        await undo();
        expect(saved()).toEqual(before);

        engineWrites.length = 0;
        await redo();
        expect(saved()).toEqual(after);
        for (const [writtenId, value] of engineWrites) {
            expect([writtenId, value]).toEqual([writtenId, saved()?.[writtenId]]);
        }
    });
});
