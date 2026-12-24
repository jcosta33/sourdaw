import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { type AppAction } from '#/utils/handlerContract';

import { handleSetDeviceParameter } from '../../../../handlers/device/handleSetDeviceParameter';
import { createTrack } from '../../../../models/Track';
import { defaultTrackState, trackStore } from '../../../../stores/trackStore';
import { setDeviceParameter } from '../setDeviceParameter';

const mocks = vi.hoisted(() => ({
    isPlaying: false,
    updateDeviceParam: vi.fn(),
    recordAutomationValue: vi.fn(),
}));

vi.mock('#/modules/Transport/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/stores')>()),
    transportStore: {
        get value() {
            return { isPlaying: mocks.isPlaying };
        },
    },
    captureGestureBeat: () => 4,
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    updateDeviceParam: mocks.updateDeviceParam,
}));

vi.mock('#/modules/Automation/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Automation/useCases')>()),
    recordAutomationValue: mocks.recordAutomationValue,
}));

// Amount 90 would derive -36.5 and 7.4; this older device holds other values.
const SAVED = { amount: 90, threshold: -18, ratio: 4 };

function engineWrites(): [string, number][] {
    return mocks.updateDeviceParam.mock.calls.map(([, , paramId, value]) => [paramId as string, value as number]);
}

function stored(): Record<string, number> | undefined {
    return trackStore.value?.tracks[0]?.devices[0]?.parameterValues;
}

function setAmount(value: number): Extract<AppAction, { type: 'setDeviceParameter' }> {
    return { type: 'setDeviceParameter', payload: { deviceId: 'gluten-1', paramId: 'amount', value } };
}

describe('a parameter that sets others along with it', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.isPlaying = false;
        configureAutomergeStoragePort(null);
        const track = createTrack({ id: 't1', name: 'Bus', kind: 'bus' });
        track.devices = [
            { id: 'gluten-1', name: 'Gluten', type: 'gluten', bypassed: false, parameterValues: { ...SAVED } },
        ];
        trackStore.set({ ...defaultTrackState, tracks: [track] });
    });

    afterEach(() => {
        trackStore.set(defaultTrackState);
    });

    it('keeps the saved values when the parameter is set to the value it has', () => {
        setDeviceParameter('gluten-1', 'amount', 90);

        expect(stored()).toEqual(SAVED);
        expect(engineWrites()).toEqual([
            ['amount', 90],
            ['threshold', -18],
            ['ratio', 4],
        ]);
    });

    it('takes the engine back to the saved values when a preview returns to the saved Amount', () => {
        setDeviceParameter('gluten-1', 'amount', 40, { transient: true });
        mocks.updateDeviceParam.mockClear();

        setDeviceParameter('gluten-1', 'amount', 90, { transient: true });

        expect(engineWrites()).toEqual([
            ['amount', 90],
            ['threshold', -18],
            ['ratio', 4],
        ]);
        expect(stored()).toEqual(SAVED);
    });

    it('records automation for Amount alone', () => {
        const track = trackStore.value!.tracks[0]!;
        trackStore.set({ ...defaultTrackState, tracks: [{ ...track, automationMode: 'write' }] });
        mocks.isPlaying = true;

        setDeviceParameter('gluten-1', 'amount', 50);

        expect(mocks.recordAutomationValue.mock.calls).toEqual([['t1', 'gluten-1:amount', 50, 4]]);
    });

    it('puts Amount back first and then the saved values after an aborted write', () => {
        const abort = handleSetDeviceParameter.prepareAbort?.(setAmount(50));
        setDeviceParameter('gluten-1', 'amount', 50);
        mocks.updateDeviceParam.mockClear();

        void abort?.();

        expect(engineWrites()).toEqual([
            ['amount', 90],
            ['threshold', -18],
            ['ratio', 4],
        ]);
    });

    it('refuses an undo when another writer changed a value set along', () => {
        const description = handleSetDeviceParameter.describe(setAmount(50));
        setDeviceParameter('gluten-1', 'amount', 50);
        setDeviceParameter('gluten-1', 'threshold', -12);
        const inverse = description.inverseAction;
        if (inverse?.type !== 'setDeviceParameter') {
            throw new Error('Expected an inverse parameter write');
        }

        expect(handleSetDeviceParameter.execute(inverse)).toEqual({ status: 'conflict' });
        expect(stored()).toEqual({ amount: 50, threshold: -12, ratio: 5 });
    });

    it('keeps an undo it described across a reload', () => {
        const action = setAmount(50);
        const { inverseAction, redoAction } = handleSetDeviceParameter.describe(action);

        expect(handleSetDeviceParameter.validateSessionEntry?.({ action, inverseAction, redoAction })).toBe(true);
    });

    it('still runs an undo recorded before values were set along, deriving them from its Amount', () => {
        const recorded = setAmount(50);
        recorded.payload.expectedValue = 90;
        recorded.payload.expectedValuePresent = true;

        expect(handleSetDeviceParameter.execute(recorded)).not.toEqual({ status: 'conflict' });
        expect(stored()).toEqual({ amount: 50, threshold: -22.5, ratio: 5 });
    });
});
