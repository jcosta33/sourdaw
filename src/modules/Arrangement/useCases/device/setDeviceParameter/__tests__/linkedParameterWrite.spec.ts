import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { type AppAction } from '#/utils/handlerContract';

import { handleSetDeviceParameter } from '../../../../handlers/device/handleSetDeviceParameter';
import { projectTrackThroughPriorBatchActions } from '../../../../handlers/projectTrackThroughPriorBatchActions';
import { asRecordedReplay, planLinkedParameterWrites } from '../../../../models/LinkedParameterWrites';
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

function place(parameterValues: Record<string, number>): void {
    const track = createTrack({ id: 't1', name: 'Bus', kind: 'bus' });
    track.devices = [{ id: 'gluten-1', name: 'Gluten', type: 'gluten', bypassed: false, parameterValues }];
    trackStore.set({ ...defaultTrackState, tracks: [track] });
}

function setAmount(value: number): Extract<AppAction, { type: 'setDeviceParameter' }> {
    return { type: 'setDeviceParameter', payload: { deviceId: 'gluten-1', paramId: 'amount', value } };
}

describe('a parameter that sets others along with it', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.isPlaying = false;
        configureAutomergeStoragePort(null);
        place(structuredClone(SAVED));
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

    it('leaves a value set along that another writer changed and restores the rest', () => {
        const description = handleSetDeviceParameter.describe(setAmount(50));
        setDeviceParameter('gluten-1', 'amount', 50);
        setDeviceParameter('gluten-1', 'threshold', -12);
        const inverse = description.inverseAction;
        if (inverse?.type !== 'setDeviceParameter') {
            throw new Error('Expected an inverse parameter write');
        }
        const context = { actions: [inverse, setAmount(90)], actionIndex: 1 };
        const track = trackStore.value!.tracks[0]!;
        const projected = projectTrackThroughPriorBatchActions(track, context);
        const next = setAmount(70);
        next.payload.expectedTrackId = 't1';
        next.payload.expectedValue = 90;

        expect(handleSetDeviceParameter.validate?.(next, context)).toBe(true);
        expect(handleSetDeviceParameter.execute(inverse)).not.toEqual({ status: 'conflict' });
        expect(stored()).toEqual({ amount: 90, threshold: -12, ratio: 4 });
        expect(projected.devices[0]?.parameterValues).toEqual(stored());
    });

    it('runs an undo recorded before values were set along and keeps the saved ones', () => {
        const recorded = setAmount(50);
        recorded.payload.expectedValue = 90;
        recorded.payload.expectedValuePresent = true;

        const context = { actions: [recorded], actionIndex: 0, replaysRecordedHistory: true };

        expect(handleSetDeviceParameter.execute(recorded, context)).not.toEqual({ status: 'conflict' });
        expect(stored()).toEqual({ amount: 50, threshold: -18, ratio: 4 });
        expect(engineWrites()).toEqual([
            ['amount', 50],
            ['threshold', -18],
            ['ratio', 4],
        ]);
    });

    it.each<{ saved: Record<string, number>; amount: number; derived: number[] }>([
        { saved: { amount: 90 }, amount: 90, derived: [-36.5, 2 + 6 * 0.9] },
        { saved: {}, amount: 50, derived: [-18, 4] },
    ])('takes the engine back to what $saved plays after an aborted write', ({ saved, amount, derived }) => {
        place(saved);
        const abort = handleSetDeviceParameter.prepareAbort?.(setAmount(40));
        setDeviceParameter('gluten-1', 'amount', 40);
        mocks.updateDeviceParam.mockClear();

        void abort?.();

        expect(engineWrites()).toEqual([
            ['amount', amount],
            ['threshold', derived[0]],
            ['ratio', derived[1]],
        ]);
    });

    it.each<{ saved: Record<string, number>; restored: number; derived: number[] }>([
        { saved: { amount: 90 }, restored: 90, derived: [-36.5, 2 + 6 * 0.9] },
        { saved: { threshold: -12, ratio: 3 }, restored: 50, derived: [-12, 3] },
        { saved: {}, restored: 50, derived: [-18, 4] },
    ])('takes the engine back to what $saved plays after a cancelled preview', ({ saved, restored, derived }) => {
        place(structuredClone(saved));
        setDeviceParameter('gluten-1', 'amount', 20, { transient: true });
        mocks.updateDeviceParam.mockClear();

        setDeviceParameter('gluten-1', 'amount', restored, { transient: true });

        expect(engineWrites()).toEqual([
            ['amount', restored],
            ['threshold', derived[0]],
            ['ratio', derived[1]],
        ]);
        expect(stored()).toEqual(saved);
    });

    it.each([
        ['an id the mapping does not give', 'amount', { makeup: { value: 3, expectedValue: null } }],
        ['a value that is not finite', 'amount', { threshold: { value: Number.NaN, expectedValue: -18 } }],
        ['an expectation that is not finite', 'amount', { threshold: { value: -12, expectedValue: Number.NaN } }],
        ['a value that is text', 'amount', { threshold: { value: '-12' as unknown as number, expectedValue: -18 } }],
        ['values along a parameter that sets none', 'threshold', { ratio: { value: 2, expectedValue: 4 } }],
        ['an entry that is null', 'amount', JSON.parse('{"threshold":null}')],
    ])('refuses a write carrying %s', (_name, paramId, linkedValues) => {
        const action = setAmount(90);
        action.payload.paramId = paramId;
        action.payload.value = paramId === 'amount' ? 90 : -18;
        action.payload.expectedDeviceType = 'gluten';
        action.payload.linkedValues = linkedValues;

        expect(handleSetDeviceParameter.isNoop?.(action)).toBe(false);
        expect(handleSetDeviceParameter.execute(action)).toEqual({ status: 'conflict' });
        expect(stored()).toEqual(SAVED);
        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
    });

    it('clamps a value set along like any other write', () => {
        const action = setAmount(80);
        action.payload.expectedDeviceType = 'gluten';
        action.payload.linkedValues = { threshold: { value: -999, expectedValue: -18 } };

        expect(handleSetDeviceParameter.isNoop?.(action)).toBe(false);
        void handleSetDeviceParameter.execute(action);

        expect(stored()).toEqual({ amount: 80, threshold: -60, ratio: 4 });
    });

    it('takes a removed Threshold back to what the saved Amount derives', () => {
        place({ amount: 90 });
        const abort = handleSetDeviceParameter.prepareAbort?.({
            type: 'setDeviceParameter',
            payload: { deviceId: 'gluten-1', paramId: 'threshold', value: -12 },
        });
        setDeviceParameter('gluten-1', 'threshold', -12);
        mocks.updateDeviceParam.mockClear();

        void abort?.();
        setDeviceParameter('gluten-1', 'threshold', -18, { deleteParameter: true });

        expect(engineWrites()).toEqual([
            ['threshold', -36.5],
            ['threshold', -36.5],
        ]);
        expect(stored()).toEqual({ amount: 90 });
    });

    it.each([
        { replaysRecordedHistory: true, projected: { amount: 50, threshold: -18, ratio: 4 } },
        { replaysRecordedHistory: false, projected: { amount: 50, threshold: -22.5, ratio: 5 } },
    ])(
        'projects a prior sibling as it will be written, replaying history: $replaysRecordedHistory',
        ({ replaysRecordedHistory, projected }) => {
            const context = { actions: [setAmount(50)], actionIndex: 1, replaysRecordedHistory };
            const track = trackStore.value?.tracks[0];
            if (!track) {
                throw new Error('Expected the placed track');
            }

            const after = projectTrackThroughPriorBatchActions(track, context);

            expect(after.devices[0]?.parameterValues).toEqual(projected);
        }
    );

    it('refuses, after a prior sibling with a null entry, without throwing', () => {
        const prior = setAmount(90);
        prior.payload.linkedValues = JSON.parse('{"threshold":null}');
        const next = setAmount(80);
        next.payload.expectedTrackId = 't1';

        const context = { actions: [prior, next], actionIndex: 1 };

        expect(() => handleSetDeviceParameter.validate?.(next, context)).not.toThrow();
    });

    it.each(['5', '[]', '"threshold"', 'null'])('refuses, after a prior sibling carrying %s', (json) => {
        const prior = setAmount(90);
        prior.payload.linkedValues = JSON.parse(json);
        const next = setAmount(80);
        next.payload.expectedTrackId = 't1';

        const context = { actions: [prior, next], actionIndex: 1 };

        expect(handleSetDeviceParameter.validate?.(next, context)).toBe(false);
    });

    it('counts no change when every replayed value belongs to another writer', () => {
        const device = trackStore.value!.tracks[0]!.devices[0]!;
        const moved = { value: -12, expectedValue: -30 };

        const plan = planLinkedParameterWrites({ device, paramId: 'amount', value: 90, replay: { threshold: moved } });

        expect(plan.changesProject).toBe(false);
        expect(plan.writes[0]).toEqual({ paramId: 'threshold', saved: -18, engine: -18 });
    });

    it('refuses a write that both skips linked values and carries them', () => {
        expect(() =>
            setDeviceParameter('gluten-1', 'amount', 50, {
                skipLinkedParameters: true,
                linkedValues: { threshold: { value: -12, expectedValue: -18 } },
            })
        ).toThrow('setDeviceParameter cannot skip linked parameters while carrying linkedValues');

        expect(stored()).toEqual(SAVED);
        expect(engineWrites()).toEqual([]);
    });

    it('writes only the source when linked values are skipped', () => {
        setDeviceParameter('gluten-1', 'amount', 50, { skipLinkedParameters: true });

        expect(stored()).toEqual({ amount: 50, threshold: -18, ratio: 4 });
        expect(engineWrites()).toEqual([['amount', 50]]);
    });

    it('restores only the source engine value after an aborted skipped write', () => {
        const abort = handleSetDeviceParameter.prepareAbort?.({
            type: 'setDeviceParameter',
            payload: { deviceId: 'gluten-1', paramId: 'amount', value: 50, skipLinkedParameters: true },
        });
        setDeviceParameter('gluten-1', 'amount', 50, { skipLinkedParameters: true });
        mocks.updateDeviceParam.mockClear();

        void abort?.();

        expect(engineWrites()).toEqual([['amount', 90]]);
    });

    it('projects a prior skip action without touching linked values and keeps non-skip behavior', () => {
        const track = trackStore.value?.tracks[0];
        if (!track) {
            throw new Error('Expected the placed track');
        }
        const skipped = setAmount(50);
        skipped.payload.skipLinkedParameters = true;

        const skippedProjection = projectTrackThroughPriorBatchActions(track, {
            actions: [skipped],
            actionIndex: 1,
        });
        const linkedProjection = projectTrackThroughPriorBatchActions(track, {
            actions: [setAmount(50)],
            actionIndex: 1,
        });

        expect(skippedProjection.devices[0]?.parameterValues).toEqual({ amount: 50, threshold: -18, ratio: 4 });
        expect(linkedProjection.devices[0]?.parameterValues).toEqual({ amount: 50, threshold: -22.5, ratio: 5 });
    });

    it('does not add linked values to a recorded skip replay', () => {
        const skipped = setAmount(50);
        skipped.payload.skipLinkedParameters = true;

        expect(asRecordedReplay(skipped, true)).toEqual(skipped);
    });

    it('restores the saved linked engine values when a recorded skip replay runs', () => {
        const action = setAmount(50);
        action.payload.skipLinkedParameters = true;
        const context = { actions: [action], actionIndex: 0, replaysRecordedHistory: true };

        expect(handleSetDeviceParameter.execute(action, context)).not.toEqual({ status: 'conflict' });
        expect(stored()).toEqual({ amount: 50, threshold: -18, ratio: 4 });
        expect(engineWrites()).toEqual([
            ['amount', 50],
            ['threshold', -18],
            ['ratio', 4],
        ]);
    });

    it('restores the saved linked engine values after an aborted recorded skip replay', () => {
        const action = setAmount(50);
        action.payload.skipLinkedParameters = true;
        const context = { actions: [action], actionIndex: 0, replaysRecordedHistory: true };
        const abort = handleSetDeviceParameter.prepareAbort?.(action, context);

        expect(handleSetDeviceParameter.execute(action, context)).not.toEqual({ status: 'conflict' });
        mocks.updateDeviceParam.mockClear();

        void abort?.();

        expect(engineWrites()).toEqual([
            ['amount', 90],
            ['threshold', -18],
            ['ratio', 4],
        ]);
    });

    it('returns conflict without writing when a handler action both skips and carries linked values', () => {
        const action = setAmount(50);
        action.payload.skipLinkedParameters = true;
        action.payload.linkedValues = { threshold: { value: -12, expectedValue: -18 } };

        expect(handleSetDeviceParameter.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(false);
        expect(handleSetDeviceParameter.execute(action)).toEqual({ status: 'conflict' });
        expect(stored()).toEqual(SAVED);
        expect(engineWrites()).toEqual([]);
    });
});
