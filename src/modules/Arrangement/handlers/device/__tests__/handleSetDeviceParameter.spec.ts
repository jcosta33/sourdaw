import { describe, it, expect, vi, beforeEach } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { handleSetDeviceParameter } from '../handleSetDeviceParameter';

const mocks = vi.hoisted(() => ({
    captureAutomationRecordingRollback: vi.fn<() => () => void>(),
    setDeviceParameter: vi.fn(),
    updateDeviceParam: vi.fn(),
    getTrackStoreState: vi.fn<
        () => {
            tracks: {
                id: string;
                name?: string;
                frozen?: boolean;
                devices: {
                    id: string;
                    name?: string;
                    bypassed?: boolean;
                    type?: string;
                    parameterValues: Record<string, number>;
                }[];
            }[];
        } | null
    >(),
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    updateDeviceParam: mocks.updateDeviceParam,
}));

vi.mock('#/modules/Automation/useCases', () => ({
    captureAutomationRecordingRollback: mocks.captureAutomationRecordingRollback,
}));

vi.mock('../../../useCases/device/setDeviceParameter/setDeviceParameter', () => ({
    setDeviceParameter: mocks.setDeviceParameter,
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

describe('handleSetDeviceParameter', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.captureAutomationRecordingRollback.mockReset();
        mocks.setDeviceParameter.mockReset();
        mocks.updateDeviceParam.mockReset();
        mocks.getTrackStoreState.mockReset();
        mocks.captureAutomationRecordingRollback.mockReturnValue(vi.fn());
        mocks.getTrackStoreState.mockReturnValue(null);
    });

    it('delegates the authoritative mutation once and reports a write', () => {
        mocks.setDeviceParameter.mockReturnValue(true);

        const result = handleSetDeviceParameter.execute({
            type: 'setDeviceParameter',
            payload: { deviceId: 'd1', paramId: 'gain', value: 0.5 },
        });

        expect(mocks.setDeviceParameter).toHaveBeenCalledWith('d1', 'gain', 0.5, {
            automationRecordingPolicy: undefined,
        });
        expect(mocks.setDeviceParameter).toHaveBeenCalledTimes(1);
        expect(result).toEqual({ status: 'written' });
    });

    it.each([true, false])(
        'keeps canonical settlement independent of current runtime authority %s',
        async (current) => {
            mocks.setDeviceParameter.mockReturnValue(true);
            mocks.getTrackStoreState.mockReturnValue({
                tracks: [{ id: 't1', devices: [{ id: 'd1', type: 'builtin-gain', parameterValues: { gain: 0.8 } }] }],
            });
            const action = {
                type: 'setDeviceParameter' as const,
                payload: { deviceId: 'd1', paramId: 'gain', value: 0.5 },
            };
            const owner = Symbol('preview');
            const context = {
                actions: [action],
                actionIndex: 0,
                deviceParameterRuntimeAuthority: {
                    trackId: 't1',
                    deviceId: 'd1',
                    paramId: 'gain',
                    owner,
                    isCurrent: () => current,
                },
            };
            expect(handleSetDeviceParameter.execute(action, context)).toEqual({ status: 'written' });
            const expectedOptions: Parameters<
                typeof import('../../../useCases/device/setDeviceParameter/setDeviceParameter').setDeviceParameter
            >[3] = {
                automationRecordingPolicy: undefined,
                runtimeOwner: owner,
            };
            if (!current) {
                expectedOptions.projectOnly = true;
            }
            expect(mocks.setDeviceParameter).toHaveBeenCalledWith('d1', 'gain', 0.5, expectedOptions);
            await handleSetDeviceParameter.prepareAbort?.(action, context)();
            expect(mocks.updateDeviceParam).toHaveBeenCalledTimes(current ? 1 : 0);
        }
    );

    it('reports no-write when the authoritative use case rejects the owner', () => {
        mocks.setDeviceParameter.mockReturnValue(false);

        const result = handleSetDeviceParameter.execute({
            type: 'setDeviceParameter',
            payload: { deviceId: 'd1', paramId: 'gain', value: 0.5 },
        });

        expect(result).toEqual({ status: 'no-write' });
    });

    it('rejects a supplied native unit mismatch before the authoritative write', () => {
        mocks.setDeviceParameter.mockReturnValue(true);
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    devices: [
                        {
                            id: 'd1',
                            name: 'EQ',
                            bypassed: false,
                            type: 'builtin-eq',
                            parameterValues: { 'eq-mid-freq': 1_000 },
                        },
                    ],
                },
            ],
        });

        const result = handleSetDeviceParameter.execute({
            type: 'setDeviceParameter',
            payload: { deviceId: 'd1', paramId: 'eq-mid-freq', value: 2_400, valueUnit: 'ms' },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setDeviceParameter).not.toHaveBeenCalled();
    });

    it('validates a supplied native unit against a device created earlier in the batch', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', frozen: false, devices: [] }],
        });
        const addDevice: Extract<AppAction, { type: 'addDevice' }> = {
            type: 'addDevice',
            payload: { trackId: 't1', deviceType: 'builtin-eq', deviceId: 'd1' },
        };
        const matching: Extract<AppAction, { type: 'setDeviceParameter' }> = {
            type: 'setDeviceParameter',
            payload: { deviceId: 'd1', paramId: 'eq-mid-freq', value: 2_400, valueUnit: 'Hz' },
        };
        const mismatched: Extract<AppAction, { type: 'setDeviceParameter' }> = {
            ...matching,
            payload: { ...matching.payload, valueUnit: 'ms' },
        };

        expect(handleSetDeviceParameter.validate?.(matching, { actions: [addDevice, matching], actionIndex: 1 })).toBe(
            true
        );
        expect(
            handleSetDeviceParameter.validate?.(mismatched, { actions: [addDevice, mismatched], actionIndex: 1 })
        ).toBe(false);
    });

    it('uses the current transaction chain when an earlier batch action added a sibling device', () => {
        mocks.setDeviceParameter.mockReturnValue(true);
        const beforePrefix = {
            tracks: [
                {
                    id: 't1',
                    frozen: false,
                    devices: [
                        {
                            id: 'd1',
                            name: 'EQ',
                            bypassed: false,
                            type: 'builtin-eq',
                            parameterValues: { 'eq-mid-freq': 1_000 },
                        },
                    ],
                },
            ],
        };
        mocks.getTrackStoreState.mockReturnValue(beforePrefix);
        const addSibling: Extract<AppAction, { type: 'addDevice' }> = {
            type: 'addDevice',
            payload: { trackId: 't1', deviceType: 'builtin-compressor', deviceId: 'd2' },
        };
        const setExisting: Extract<AppAction, { type: 'setDeviceParameter' }> = {
            type: 'setDeviceParameter',
            payload: {
                deviceId: 'd1',
                paramId: 'eq-mid-freq',
                value: 2_400,
                valueUnit: 'Hz',
                expectedTrackId: 't1',
                expectedDeviceType: 'builtin-eq',
                expectedDeviceIds: ['d1', 'd2'],
                expectedValue: 1_000,
                expectedValuePresent: true,
                expectedTrackFrozen: false,
            },
        };
        const context = { actions: [addSibling, setExisting], actionIndex: 1 };

        expect(handleSetDeviceParameter.validate?.(setExisting, context)).toBe(true);

        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    ...beforePrefix.tracks[0]!,
                    devices: [
                        beforePrefix.tracks[0]!.devices[0]!,
                        {
                            id: 'd2',
                            name: 'Compressor',
                            bypassed: false,
                            type: 'builtin-compressor',
                            parameterValues: {},
                        },
                    ],
                },
            ],
        });

        expect(handleSetDeviceParameter.execute(setExisting, context)).toEqual({ status: 'written' });
        expect(mocks.setDeviceParameter).toHaveBeenCalledWith('d1', 'eq-mid-freq', 2_400, {
            automationRecordingPolicy: undefined,
        });
    });

    it('provides a description reflecting the parameter', () => {
        const desc = handleSetDeviceParameter.describe({
            type: 'setDeviceParameter',
            payload: { deviceId: 'd1', paramId: 'gain', value: 0.5 },
        });
        expect(desc.label).toBe('Set gain');
        expect(desc.inverseAction).toBeNull();
    });

    it('describes the exact committed compressor parameter outcome', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 'track-bass-di',
                    name: 'Bass DI',
                    devices: [
                        {
                            id: 'device-bass-di-compressor',
                            name: 'Compressor',
                            type: 'builtin-compressor',
                            parameterValues: { 'comp-threshold': -24 },
                        },
                    ],
                },
            ],
        });

        const desc = handleSetDeviceParameter.describe({
            type: 'setDeviceParameter',
            payload: {
                deviceId: 'device-bass-di-compressor',
                paramId: 'comp-threshold',
                value: -18,
            },
        });

        expect(desc.label).toBe('Bass DI · Compressor Threshold -24 → -18 dB');
    });

    it('formats Crust Gain ArrowDown IEEE-754 floats cleanly without IDs', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 'track-bass',
                    name: 'Bass',
                    devices: [
                        {
                            id: 'device-bass-crust',
                            name: 'Crust',
                            type: 'crust',
                            parameterValues: { gain: 17.799999999999997 },
                        },
                    ],
                },
            ],
        });

        const desc = handleSetDeviceParameter.describe({
            type: 'setDeviceParameter',
            payload: {
                deviceId: 'device-bass-crust',
                paramId: 'gain',
                value: 17.699999999999996,
            },
        });

        expect(desc.label).toBe('Bass · Crust Gain +17.8 → +17.7 dB');
        expect(desc.label).not.toContain('track-bass');
        expect(desc.label).not.toContain('device-bass-crust');
        expect(desc.label).not.toContain('crust');
    });

    it('formats ratio units on each numeric side', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 'track-bass-di',
                    name: 'Bass DI',
                    devices: [
                        {
                            id: 'device-bass-di-compressor',
                            name: 'Compressor',
                            type: 'builtin-compressor',
                            parameterValues: { 'comp-ratio': 2 },
                        },
                    ],
                },
            ],
        });

        const desc = handleSetDeviceParameter.describe({
            type: 'setDeviceParameter',
            payload: {
                deviceId: 'device-bass-di-compressor',
                paramId: 'comp-ratio',
                value: 4,
            },
        });

        expect(desc.label).toBe('Bass DI · Compressor Ratio 2:1 → 4:1');
    });

    it('normalizes negative zero in dB labels', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 'track-bass-di',
                    name: 'Bass DI',
                    devices: [
                        {
                            id: 'device-bass-di-compressor',
                            name: 'Compressor',
                            type: 'builtin-compressor',
                            parameterValues: { 'comp-threshold': -0.0000001 },
                        },
                    ],
                },
            ],
        });

        const desc = handleSetDeviceParameter.describe({
            type: 'setDeviceParameter',
            payload: {
                deviceId: 'device-bass-di-compressor',
                paramId: 'comp-threshold',
                value: -3,
            },
        });

        expect(desc.label).toBe('Bass DI · Compressor Threshold 0 → -3 dB');
    });

    it('formats choice parameters with their choice labels', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 'track-vox',
                    name: 'Vocal',
                    devices: [
                        {
                            id: 'device-filter',
                            name: 'Filter',
                            type: 'builtin-filter',
                            parameterValues: { 'filter-type': 0 },
                        },
                    ],
                },
            ],
        });

        const desc = handleSetDeviceParameter.describe({
            type: 'setDeviceParameter',
            payload: {
                deviceId: 'device-filter',
                paramId: 'filter-type',
                value: 1,
            },
        });

        expect(desc.label).toBe('Vocal · Filter Type Lowpass → Highpass');
    });

    it('formats bool parameters as Off and On', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 'track-wide',
                    name: 'Wide',
                    devices: [
                        {
                            id: 'device-widener',
                            name: 'Widener',
                            type: 'builtin-stereo-widener',
                            parameterValues: { 'width-mono-bass-steep': 0 },
                        },
                    ],
                },
            ],
        });

        const desc = handleSetDeviceParameter.describe({
            type: 'setDeviceParameter',
            payload: {
                deviceId: 'device-widener',
                paramId: 'width-mono-bass-steep',
                value: 1,
            },
        });

        expect(desc.label).toBe('Wide · Widener Steep Mono Bass Off → On');
    });

    it('uses higher precision when distinct sub-0.001 values would otherwise match', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 'track-bass',
                    name: 'Bass',
                    devices: [
                        {
                            id: 'device-crust',
                            name: 'Crust',
                            type: 'crust',
                            parameterValues: { gain: 0.0001 },
                        },
                    ],
                },
            ],
        });

        const desc = handleSetDeviceParameter.describe({
            type: 'setDeviceParameter',
            payload: {
                deviceId: 'device-crust',
                paramId: 'gain',
                value: 0.0002,
            },
        });

        expect(desc.label).toBe('Bass · Crust Gain +0.0001 → +0.0002 dB');
    });

    it('preserves precision for distinct sub-0.001 changes around larger frequencies', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 'track-synth',
                    name: 'Synth',
                    devices: [
                        {
                            id: 'device-filter',
                            name: 'Filter',
                            type: 'builtin-filter',
                            parameterValues: { 'filter-cutoff': 100.0001 },
                        },
                    ],
                },
            ],
        });

        const desc = handleSetDeviceParameter.describe({
            type: 'setDeviceParameter',
            payload: {
                deviceId: 'device-filter',
                paramId: 'filter-cutoff',
                value: 100.0002,
            },
        });

        expect(desc.label).toBe('Synth · Filter Cutoff 100.0001 → 100.0002 Hz');
    });

    it('describes an inverse restoring the previous parameter value', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', devices: [{ id: 'd1', type: 'compressor', parameterValues: { gain: 0.8 } }] }],
        });

        const desc = handleSetDeviceParameter.describe({
            type: 'setDeviceParameter',
            payload: { deviceId: 'd1', paramId: 'gain', value: 0.5 },
        });

        expect(desc.inverseAction).toEqual({
            type: 'setDeviceParameter',
            payload: {
                deviceId: 'd1',
                paramId: 'gain',
                value: 0.8,
                expectedTrackId: 't1',
                expectedDeviceType: 'compressor',
                expectedDeviceIds: ['d1'],
                expectedValue: 0.5,
                expectedValuePresent: true,
            },
        });
    });

    it.each([
        ['track owner', { expectedTrackId: 'other-track' }],
        ['device type', { expectedDeviceType: 'eq' }],
        ['device chain', { expectedDeviceIds: ['other-device'] }],
        ['current value', { expectedValue: 0.7 }],
    ] as const)('rejects a stale app-owned %s guard before mutation', (_label, staleGuard) => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', devices: [{ id: 'd1', type: 'compressor', parameterValues: { gain: 0.8 } }] }],
        });
        const action: Extract<AppAction, { type: 'setDeviceParameter' }> = {
            type: 'setDeviceParameter',
            payload: {
                deviceId: 'd1',
                paramId: 'gain',
                value: 0.5,
                expectedTrackId: 't1',
                expectedDeviceType: 'compressor',
                expectedDeviceIds: ['d1'],
                expectedValue: 0.8,
                ...staleGuard,
            },
        };

        expect(handleSetDeviceParameter.execute(action)).toEqual({ status: 'conflict' });
        expect(mocks.setDeviceParameter).not.toHaveBeenCalled();
    });

    it('rejects a stale app-owned frozen eligibility guard before mutation', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    frozen: true,
                    devices: [{ id: 'd1', type: 'compressor', parameterValues: { gain: 0.8 } }],
                },
            ],
        });

        const result = handleSetDeviceParameter.execute({
            type: 'setDeviceParameter',
            payload: {
                deviceId: 'd1',
                paramId: 'gain',
                value: 0.5,
                expectedTrackId: 't1',
                expectedDeviceType: 'compressor',
                expectedDeviceIds: ['d1'],
                expectedValue: 0.8,
                expectedTrackFrozen: false,
            },
        });

        expect(result).toEqual({ status: 'conflict' });
        expect(mocks.setDeviceParameter).not.toHaveBeenCalled();
    });

    it('describes presence-aware undo and redo when a declared parameter is absent', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    frozen: false,
                    devices: [{ id: 'd1', type: 'grand-boule', parameterValues: {} }],
                },
            ],
        });

        const desc = handleSetDeviceParameter.describe({
            type: 'setDeviceParameter',
            payload: { deviceId: 'd1', paramId: 'lidPosition', value: 0.5 },
        });

        expect(desc.inverseAction).toEqual({
            type: 'setDeviceParameter',
            payload: {
                deviceId: 'd1',
                paramId: 'lidPosition',
                value: 1,
                deleteParameter: true,
                expectedDeviceIds: ['d1'],
                expectedDeviceType: 'grand-boule',
                expectedTrackFrozen: false,
                expectedTrackId: 't1',
                expectedValue: 0.5,
                expectedValuePresent: true,
            },
        });
        expect(desc.redoAction).toEqual({
            type: 'setDeviceParameter',
            payload: {
                deviceId: 'd1',
                paramId: 'lidPosition',
                value: 0.5,
                expectedDeviceIds: ['d1'],
                expectedDeviceType: 'grand-boule',
                expectedTrackFrozen: false,
                expectedTrackId: 't1',
                expectedValue: undefined,
                expectedValuePresent: false,
            },
        });
    });

    it('preserves an explicit expected value as a present-value redo guard before a batch-created device exists', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [] });

        const desc = handleSetDeviceParameter.describe({
            type: 'setDeviceParameter',
            payload: {
                deviceId: 'd1',
                paramId: 'filter-cutoff',
                value: 250,
                expectedTrackId: 't1',
                expectedDeviceType: 'builtin-filter',
                expectedDeviceIds: ['d1'],
                expectedValue: 1_000,
                expectedTrackFrozen: false,
            },
        });

        expect(desc.redoAction).toEqual({
            type: 'setDeviceParameter',
            payload: {
                deviceId: 'd1',
                paramId: 'filter-cutoff',
                value: 250,
                expectedDeviceIds: ['d1'],
                expectedDeviceType: 'builtin-filter',
                expectedTrackFrozen: false,
                expectedTrackId: 't1',
                expectedValue: 1_000,
                expectedValuePresent: true,
            },
        });
    });

    it('restores the Levain legacy-only Master value in abort and presence-aware replay', async () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    frozen: false,
                    devices: [
                        {
                            id: 'd1',
                            name: 'Levain',
                            bypassed: false,
                            type: 'levain',
                            parameterValues: { master_gain: 0.42 },
                        },
                    ],
                },
            ],
        });
        const action: Extract<AppAction, { type: 'setDeviceParameter' }> = {
            type: 'setDeviceParameter',
            payload: {
                deviceId: 'd1',
                paramId: 'masterGain',
                value: 0.61,
                expectedTrackId: 't1',
                expectedDeviceType: 'levain',
                expectedDeviceIds: ['d1'],
                expectedTrackFrozen: false,
                expectedValuePresent: false,
                automationRecordingPolicy: 'suppressed',
            },
        };
        const context = { actions: [action], actionIndex: 0 };
        const { inverseAction, redoAction } = handleSetDeviceParameter.describe(action, context);
        expect(inverseAction?.payload).toMatchObject({
            value: 0.42,
            deleteParameter: true,
            expectedValue: 0.61,
            expectedValuePresent: true,
        });
        expect(redoAction?.payload).toMatchObject({
            value: 0.61,
            expectedValue: undefined,
            expectedValuePresent: false,
        });

        await handleSetDeviceParameter.prepareAbort?.(action, context)();
        expect(mocks.updateDeviceParam).toHaveBeenCalledExactlyOnceWith('t1', 'd1', 'masterGain', 0.42);
    });

    it('keeps the recorded replay value when deleting another device’s Master parameter', () => {
        mocks.setDeviceParameter.mockReturnValue(true);
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    frozen: false,
                    devices: [{ id: 'd1', type: 'toaster', parameterValues: { masterGain: 0.61, master_gain: 0.42 } }],
                },
            ],
        });
        const result = handleSetDeviceParameter.execute({
            type: 'setDeviceParameter',
            payload: {
                deviceId: 'd1',
                paramId: 'masterGain',
                value: 0.77,
                deleteParameter: true,
                expectedTrackId: 't1',
                expectedDeviceType: 'toaster',
                expectedDeviceIds: ['d1'],
                expectedTrackFrozen: false,
                expectedValuePresent: true,
                expectedValue: 0.61,
                automationRecordingPolicy: 'suppressed',
            },
        });

        expect(result).toEqual({ status: 'written' });
        expect(mocks.setDeviceParameter).toHaveBeenCalledExactlyOnceWith('d1', 'masterGain', 0.77, {
            deleteParameter: true,
            automationRecordingPolicy: 'suppressed',
        });
    });

    it('detects an unchanged parameter value as a semantic no-op', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', devices: [{ id: 'd1', parameterValues: { gain: 0.5 } }] }],
        });

        const isNoop = handleSetDeviceParameter.isNoop?.({
            type: 'setDeviceParameter',
            payload: { deviceId: 'd1', paramId: 'gain', value: 0.5 },
        });

        expect(isNoop).toBe(true);
    });

    it('restores runtime and automation-recording state through the abort owner', async () => {
        const rollbackAutomationRecording = vi.fn();
        mocks.captureAutomationRecordingRollback.mockReturnValue(rollbackAutomationRecording);
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', devices: [{ id: 'd1', type: 'compressor', parameterValues: { gain: 0.8 } }] }],
        });
        const action: Extract<AppAction, { type: 'setDeviceParameter' }> = {
            type: 'setDeviceParameter',
            payload: { deviceId: 'd1', paramId: 'gain', value: 0.5 },
        };

        await handleSetDeviceParameter.prepareAbort?.(action)();

        expect(mocks.updateDeviceParam).toHaveBeenCalledWith('t1', 'd1', 'gain', 0.8);
        expect(rollbackAutomationRecording).toHaveBeenCalledOnce();
        expect(handleSetDeviceParameter.requiresAbortCompensation).toBe(false);
    });

    // A Bacteria band body is not a declared parameter, so a band that has
    // never had one stores no value; an aborted first pick has to stop the
    // body in the engine by sending its undeclared default, no body (-1).
    it('rolls an aborted first body pick back to no body in the engine', async () => {
        mocks.updateDeviceParam.mockImplementation(() => undefined);
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    devices: [{ id: 'd1', type: 'bacteria', parameterValues: { band0_convolutionEnabled: 1 } }],
                },
            ],
        });
        const action: Extract<AppAction, { type: 'setDeviceParameter' }> = {
            type: 'setDeviceParameter',
            payload: { deviceId: 'd1', paramId: 'band0_convolutionIr', value: 2 },
        };

        await handleSetDeviceParameter.prepareAbort?.(action)();

        expect(mocks.updateDeviceParam.mock.calls).toEqual([['t1', 'd1', 'band0_convolutionIr', -1]]);
    });

    it('still restores automation-recording state when runtime rollback fails', () => {
        const rollbackAutomationRecording = vi.fn();
        mocks.captureAutomationRecordingRollback.mockReturnValue(rollbackAutomationRecording);
        mocks.updateDeviceParam.mockImplementation(() => {
            throw new Error('runtime unavailable');
        });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', devices: [{ id: 'd1', type: 'compressor', parameterValues: { gain: 0.8 } }] }],
        });
        const action: Extract<AppAction, { type: 'setDeviceParameter' }> = {
            type: 'setDeviceParameter',
            payload: { deviceId: 'd1', paramId: 'gain', value: 0.5 },
        };

        const rollback = handleSetDeviceParameter.prepareAbort?.(action);

        expect(rollback).toBeTypeOf('function');
        expect(() => rollback?.()).toThrow('manual repair is required: runtime unavailable');
        expect(rollbackAutomationRecording).toHaveBeenCalledOnce();
    });

    it('carries a suppressed recording policy into the write it delegates', async () => {
        mocks.setDeviceParameter.mockReturnValue(true);

        await handleSetDeviceParameter.execute({
            type: 'setDeviceParameter',
            payload: { deviceId: 'd1', paramId: 'gain', value: 0.5, automationRecordingPolicy: 'suppressed' },
        });

        expect(mocks.setDeviceParameter).toHaveBeenCalledWith('d1', 'gain', 0.5, {
            automationRecordingPolicy: 'suppressed',
        });
    });

    it('carries a suppressed recording policy into the inverse and redo it describes', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    frozen: false,
                    devices: [{ id: 'd1', type: 'builtin-filter', parameterValues: { 'filter-cutoff': 1_000 } }],
                },
            ],
        });

        const desc = handleSetDeviceParameter.describe({
            type: 'setDeviceParameter',
            payload: {
                deviceId: 'd1',
                paramId: 'filter-cutoff',
                value: 250,
                automationRecordingPolicy: 'suppressed',
            },
        });

        expect(desc.inverseAction).toMatchObject({
            type: 'setDeviceParameter',
            payload: { automationRecordingPolicy: 'suppressed' },
        });
        expect(desc.redoAction).toMatchObject({
            type: 'setDeviceParameter',
            payload: { automationRecordingPolicy: 'suppressed' },
        });
    });

    it('carries native unit metadata into the inverse and redo it describes', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    frozen: false,
                    devices: [
                        {
                            id: 'd1',
                            name: 'EQ',
                            bypassed: false,
                            type: 'builtin-eq',
                            parameterValues: { 'eq-mid-freq': 1_000 },
                        },
                    ],
                },
            ],
        });

        const desc = handleSetDeviceParameter.describe({
            type: 'setDeviceParameter',
            payload: { deviceId: 'd1', paramId: 'eq-mid-freq', value: 2_400, valueUnit: 'Hz' },
        });

        expect(desc.inverseAction).toMatchObject({
            type: 'setDeviceParameter',
            payload: { valueUnit: 'Hz' },
        });
        expect(desc.redoAction).toMatchObject({
            type: 'setDeviceParameter',
            payload: { valueUnit: 'Hz' },
        });
    });

    it.each([
        { forward: 'Hz', inverse: undefined, redo: 'Hz', accepted: false },
        { forward: 'Hz', inverse: 'ms', redo: 'Hz', accepted: false },
        { forward: 'Hz', inverse: 'Hz', redo: undefined, accepted: false },
        { forward: 'Hz', inverse: 'Hz', redo: 'ms', accepted: false },
        { forward: undefined, inverse: 'Hz', redo: undefined, accepted: false },
        { forward: undefined, inverse: undefined, redo: 'Hz', accepted: false },
        { forward: undefined, inverse: undefined, redo: undefined, accepted: true },
        { forward: 'Hz', inverse: 'Hz', redo: 'Hz', accepted: true },
    ] as const)(
        'validates persisted units $forward / $inverse / $redo without live state: $accepted',
        ({ forward, inverse, redo, accepted }) => {
            const result = handleSetDeviceParameter.validateSessionEntry?.({
                action: {
                    type: 'setDeviceParameter',
                    payload: { deviceId: 'd1', paramId: 'eq-mid-freq', value: 2400, valueUnit: forward },
                },
                inverseAction: {
                    type: 'setDeviceParameter',
                    payload: { deviceId: 'd1', paramId: 'eq-mid-freq', value: 1000, valueUnit: inverse },
                },
                redoAction: {
                    type: 'setDeviceParameter',
                    payload: { deviceId: 'd1', paramId: 'eq-mid-freq', value: 2400, valueUnit: redo },
                },
            });

            expect(result).toBe(accepted);
            expect(mocks.getTrackStoreState).not.toHaveBeenCalled();
        }
    );

    it.each([
        { replayLeg: 'inverseAction', valueUnit: undefined },
        { replayLeg: 'redoAction', valueUnit: undefined },
        { replayLeg: 'inverseAction', valueUnit: 'Hz' },
        { replayLeg: 'redoAction', valueUnit: 'Hz' },
    ] as const)('rejects a different operation in $replayLeg even with unit $valueUnit', ({ replayLeg, valueUnit }) => {
        const action: Extract<AppAction, { type: 'setDeviceParameter' }> = {
            type: 'setDeviceParameter',
            payload: { deviceId: 'd1', paramId: 'eq-mid-freq', value: 2400, valueUnit },
        };
        const unrelatedAction: Extract<AppAction, { type: 'setTrackGain' }> = {
            type: 'setTrackGain',
            payload: { trackId: 't1', gain: 0.5, expectedGain: 0.8 },
        };

        expect(
            handleSetDeviceParameter.validateSessionEntry?.({
                action,
                inverseAction: replayLeg === 'inverseAction' ? unrelatedAction : action,
                redoAction: replayLeg === 'redoAction' ? unrelatedAction : action,
            })
        ).toBe(false);
        expect(mocks.getTrackStoreState).not.toHaveBeenCalled();
    });

    it.each([undefined, 'Hz'] as const)('accepts null inverse and absent redo with unit %s', (valueUnit) => {
        expect(
            handleSetDeviceParameter.validateSessionEntry?.({
                action: {
                    type: 'setDeviceParameter',
                    payload: { deviceId: 'd1', paramId: 'eq-mid-freq', value: 2400, valueUnit },
                },
                inverseAction: null,
            })
        ).toBe(true);
    });

    it('leaves the automation-recording maps alone when aborting a suppressed edit', async () => {
        // `vi.clearAllMocks` drops recorded calls but keeps implementations, so a
        // throwing runtime writer set by an earlier case would still be in place.
        mocks.updateDeviceParam.mockImplementation(() => undefined);
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', devices: [{ id: 'd1', type: 'compressor', parameterValues: { gain: 0.8 } }] }],
        });
        const action: Extract<AppAction, { type: 'setDeviceParameter' }> = {
            type: 'setDeviceParameter',
            payload: { deviceId: 'd1', paramId: 'gain', value: 0.5, automationRecordingPolicy: 'suppressed' },
        };

        await handleSetDeviceParameter.prepareAbort?.(action)();

        // The runtime parameter still goes back: the engine write happened.
        expect(mocks.updateDeviceParam).toHaveBeenCalledWith('t1', 'd1', 'gain', 0.8);
        expect(mocks.captureAutomationRecordingRollback).not.toHaveBeenCalled();
    });

    it('still reports a failed runtime rollback for a suppressed edit', () => {
        mocks.updateDeviceParam.mockImplementation(() => {
            throw new Error('runtime unavailable');
        });
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [{ id: 't1', devices: [{ id: 'd1', type: 'compressor', parameterValues: { gain: 0.8 } }] }],
        });
        const action: Extract<AppAction, { type: 'setDeviceParameter' }> = {
            type: 'setDeviceParameter',
            payload: { deviceId: 'd1', paramId: 'gain', value: 0.5, automationRecordingPolicy: 'suppressed' },
        };

        const rollback = handleSetDeviceParameter.prepareAbort?.(action);

        expect(() => rollback?.()).toThrow('manual repair is required: runtime unavailable');
        expect(mocks.captureAutomationRecordingRollback).not.toHaveBeenCalled();
    });

    it.each([
        {
            forward: 'suppressed' as const,
            name: 'a suppressed forward against an unsuppressed inverse',
            replay: undefined,
        },
        {
            forward: undefined,
            name: 'an unsuppressed forward against a suppressed inverse',
            replay: 'suppressed' as const,
        },
    ])('refuses a persisted entry pairing $name', ({ forward, replay }) => {
        const accepted = handleSetDeviceParameter.validateSessionEntry?.({
            action: {
                type: 'setDeviceParameter',
                payload: { deviceId: 'd1', paramId: 'gain', value: 0.5, automationRecordingPolicy: forward },
            },
            inverseAction: {
                type: 'setDeviceParameter',
                payload: { deviceId: 'd1', paramId: 'gain', value: 0.8, automationRecordingPolicy: replay },
            },
        });

        expect(accepted).toBe(false);
    });

    it.each([{ policy: 'suppressed' as const }, { policy: undefined }])(
        'accepts a persisted entry whose forward, inverse and redo all agree on $policy',
        ({ policy }) => {
            const accepted = handleSetDeviceParameter.validateSessionEntry?.({
                action: {
                    type: 'setDeviceParameter',
                    payload: { deviceId: 'd1', paramId: 'gain', value: 0.5, automationRecordingPolicy: policy },
                },
                inverseAction: {
                    type: 'setDeviceParameter',
                    payload: { deviceId: 'd1', paramId: 'gain', value: 0.8, automationRecordingPolicy: policy },
                },
                redoAction: {
                    type: 'setDeviceParameter',
                    payload: { deviceId: 'd1', paramId: 'gain', value: 0.5, automationRecordingPolicy: policy },
                },
            });

            expect(accepted).toBe(true);
        }
    );

    it('refuses a persisted entry whose redo alone drops the suppressed policy', () => {
        const accepted = handleSetDeviceParameter.validateSessionEntry?.({
            action: {
                type: 'setDeviceParameter',
                payload: { deviceId: 'd1', paramId: 'gain', value: 0.5, automationRecordingPolicy: 'suppressed' },
            },
            inverseAction: {
                type: 'setDeviceParameter',
                payload: { deviceId: 'd1', paramId: 'gain', value: 0.8, automationRecordingPolicy: 'suppressed' },
            },
            redoAction: { type: 'setDeviceParameter', payload: { deviceId: 'd1', paramId: 'gain', value: 0.5 } },
        });

        expect(accepted).toBe(false);
    });

    // `docs/manual/devices/07-gluten.md` prints this flag as a promise to the
    // user — "individual control moves *are* recorded" — and Grinder's page
    // relies on it for the assistant route. The manual carried the opposite
    // claim for a year because whoever routed `setGlutenParamWithAudio` through
    // `executeAppAction` had no way to know a page depended on the outcome.
    // Flipping this to `false` makes both pages wrong.
    it('is undoable', () => {
        expect(handleSetDeviceParameter.undoable).toBe(true);
    });

    it('returns conflict when a guarded replay passes guards but setDeviceParameter returns false, while unguarded returns no-write', () => {
        mocks.getTrackStoreState.mockReturnValue({
            tracks: [
                {
                    id: 't1',
                    frozen: false,
                    devices: [{ id: 'd1', type: 'builtin-eq', parameterValues: { gain: 0.8 } }],
                },
            ],
        });
        mocks.setDeviceParameter.mockReturnValue(false);

        expect(
            handleSetDeviceParameter.execute({
                type: 'setDeviceParameter',
                payload: {
                    deviceId: 'd1',
                    paramId: 'gain',
                    value: 0.5,
                    expectedTrackId: 't1',
                    expectedDeviceType: 'builtin-eq',
                    expectedDeviceIds: ['d1'],
                    expectedValue: 0.8,
                    expectedValuePresent: true,
                    expectedTrackFrozen: false,
                },
            })
        ).toEqual({ status: 'conflict' });

        expect(
            handleSetDeviceParameter.execute({
                type: 'setDeviceParameter',
                payload: { deviceId: 'd1', paramId: 'gain', value: 0.5 },
            })
        ).toEqual({ status: 'no-write' });
    });
});
