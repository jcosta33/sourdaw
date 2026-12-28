import { afterEach, describe, expect, it, vi } from 'vitest';

import { defaultTrackState, type Track } from '#/modules/Arrangement/stores';
import { createTrack, setTrackStoreState } from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import * as automationUseCases from '#/modules/Automation/useCases';
import * as commandUseCases from '#/modules/Command/useCases';

import { addAutomationLaneWithBaseValue, buildMissingBuiltinBaseValueAction } from '../addBuiltinAutomationLane';

const TRACK_ID = 'space-bus';

function makeDutchOvenTrack(parameterValues: Record<string, number>, overrides: Partial<Track> = {}): Track {
    return {
        ...createTrack({ id: TRACK_ID, name: 'Space Bus', kind: 'bus' }),
        devices: [
            {
                id: 'dutch-oven-1',
                name: 'Proof Chamber',
                type: 'dutch-oven',
                bypassed: false,
                parameterValues,
            },
        ],
        ...overrides,
    };
}

describe('buildMissingBuiltinBaseValueAction', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        setTrackStoreState(structuredClone(defaultTrackState));
        automationStore.set({ lanes: [] });
    });

    it('returns null for track gain, pan, and send targets', () => {
        const track = makeDutchOvenTrack({ mix: 1 });
        expect(buildMissingBuiltinBaseValueAction({ trackId: TRACK_ID, parameterId: 'gain', track })).toBeNull();
        expect(buildMissingBuiltinBaseValueAction({ trackId: TRACK_ID, parameterId: 'pan', track })).toBeNull();
        expect(buildMissingBuiltinBaseValueAction({ trackId: TRACK_ID, parameterId: 'send:bus-1', track })).toBeNull();
    });

    it('returns null when the track is missing', () => {
        setTrackStoreState({ ...defaultTrackState, tracks: [] });
        expect(
            buildMissingBuiltinBaseValueAction({ trackId: 'missing-track', parameterId: 'dutch-oven-1:decay_eq_2' })
        ).toBeNull();
    });

    it('returns null when the target device parameter already stores a finite value', () => {
        const track = makeDutchOvenTrack({ mix: 1, decay_eq_2: 1.5 });
        expect(
            buildMissingBuiltinBaseValueAction({
                trackId: TRACK_ID,
                parameterId: 'dutch-oven-1:decay_eq_2',
                track,
            })
        ).toBeNull();
    });

    it('returns null for external plugin targets even when parameterValues is empty', () => {
        const track: Track = {
            ...createTrack({ id: TRACK_ID, name: 'External Bus', kind: 'bus' }),
            devices: [
                {
                    id: 'ext-1',
                    name: 'External Reverb',
                    type: 'external-plugin',
                    externalInstanceId: 'inst-1',
                    bypassed: false,
                    parameterValues: {},
                },
            ],
        };
        expect(
            buildMissingBuiltinBaseValueAction({
                trackId: TRACK_ID,
                parameterId: 'ext-1:42',
                track,
            })
        ).toBeNull();
    });

    it('returns null for ambiguous legacy type targets and unknown or non-automatable parameters', () => {
        const track = makeDutchOvenTrack({ mix: 1 });
        expect(
            buildMissingBuiltinBaseValueAction({
                trackId: TRACK_ID,
                parameterId: 'dutch-oven:decay_eq_2',
                track,
            })
        ).toBeNull();
        expect(
            buildMissingBuiltinBaseValueAction({
                trackId: TRACK_ID,
                parameterId: 'dutch-oven-1:nonexistent_param',
                track,
            })
        ).toBeNull();
        expect(
            buildMissingBuiltinBaseValueAction({
                trackId: TRACK_ID,
                parameterId: 'dutch-oven-1:fdn_damping_version',
                track,
            })
        ).toBeNull();
    });

    it('returns null when the parameter is an own property even with non-finite or undefined value', () => {
        for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, undefined]) {
            const parameterValues = { mix: 1, decay_eq_2: value } as unknown as Record<string, number>;
            const track = makeDutchOvenTrack(parameterValues);
            expect(
                buildMissingBuiltinBaseValueAction({
                    trackId: TRACK_ID,
                    parameterId: 'dutch-oven-1:decay_eq_2',
                    track,
                })
            ).toBeNull();
        }
    });

    it('returns a guarded, suppressed setDeviceParameter action with the declared default for a missing built-in key', () => {
        const track = makeDutchOvenTrack({ mix: 1 }, { frozen: true });
        setTrackStoreState({ ...defaultTrackState, tracks: [track] });

        expect(
            buildMissingBuiltinBaseValueAction({
                trackId: TRACK_ID,
                parameterId: 'dutch-oven-1:decay_eq_2',
            })
        ).toEqual({
            type: 'setDeviceParameter',
            payload: {
                deviceId: 'dutch-oven-1',
                paramId: 'decay_eq_2',
                value: 1,
                expectedTrackId: TRACK_ID,
                expectedDeviceType: 'dutch-oven',
                expectedDeviceIds: ['dutch-oven-1'],
                expectedValuePresent: false,
                expectedTrackFrozen: true,
                automationRecordingPolicy: 'suppressed',
            },
        });
    });
});

describe('addAutomationLaneWithBaseValue', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        setTrackStoreState(structuredClone(defaultTrackState));
        automationStore.set({ lanes: [] });
    });

    it('does nothing when an exact track-level lane already exists', () => {
        setTrackStoreState({ ...defaultTrackState, tracks: [makeDutchOvenTrack({ mix: 1 })] });
        automationStore.set({
            lanes: [
                {
                    id: 'lane-exact',
                    trackId: TRACK_ID,
                    parameterId: 'dutch-oven-1:decay_eq_2',
                    parameterName: 'Decay EQ Mid',
                    points: [],
                    objects: [],
                    visible: true,
                    enabled: true,
                    collapsed: false,
                    minValue: 0.25,
                    maxValue: 4,
                },
            ],
        });
        const batchSpy = vi.spyOn(commandUseCases, 'executeUserAppActionBatch').mockResolvedValue();
        const addSpy = vi.spyOn(automationUseCases, 'addAutomationLane').mockImplementation(() => {});

        addAutomationLaneWithBaseValue(TRACK_ID, 'dutch-oven-1:decay_eq_2', 'Decay EQ Mid');

        expect(batchSpy).not.toHaveBeenCalled();
        expect(addSpy).not.toHaveBeenCalled();
    });

    it('does nothing when an equivalent legacy track-level lane already exists', () => {
        setTrackStoreState({ ...defaultTrackState, tracks: [makeDutchOvenTrack({ mix: 1 })] });
        automationStore.set({
            lanes: [
                {
                    id: 'lane-legacy',
                    trackId: TRACK_ID,
                    parameterId: 'dutch-oven:decay_eq_2',
                    parameterName: 'Decay EQ Mid',
                    points: [],
                    objects: [],
                    visible: true,
                    enabled: true,
                    collapsed: false,
                    minValue: 0.25,
                    maxValue: 4,
                },
            ],
        });
        const batchSpy = vi.spyOn(commandUseCases, 'executeUserAppActionBatch').mockResolvedValue();
        const addSpy = vi.spyOn(automationUseCases, 'addAutomationLane').mockImplementation(() => {});

        addAutomationLaneWithBaseValue(TRACK_ID, 'dutch-oven-1:decay_eq_2', 'Decay EQ Mid');

        expect(batchSpy).not.toHaveBeenCalled();
        expect(addSpy).not.toHaveBeenCalled();
    });

    it('passes shouldExecute excluding its minted laneId when batching a missing built-in base value', () => {
        setTrackStoreState({ ...defaultTrackState, tracks: [makeDutchOvenTrack({ mix: 1 })] });
        automationStore.set({ lanes: [] });
        const batchSpy = vi.spyOn(commandUseCases, 'executeUserAppActionBatch').mockResolvedValue();

        addAutomationLaneWithBaseValue(TRACK_ID, 'dutch-oven-1:decay_eq_2', 'Decay EQ Mid');

        expect(batchSpy).toHaveBeenCalledTimes(1);
        const [actions, options] = batchSpy.mock.calls[0]!;
        const addAction = actions[1];
        expect(addAction).toEqual({
            type: 'addAutomationLane',
            payload: {
                trackId: TRACK_ID,
                parameterId: 'dutch-oven-1:decay_eq_2',
                parameterName: 'Decay EQ Mid',
                laneId: expect.stringMatching(/^auto-/),
            },
        });
        const mintedLaneId = (addAction as { payload: { laneId: string } }).payload.laneId;
        expect(options).not.toHaveProperty('shouldCommit');
        expect(options?.shouldExecute?.()).toBe(true);
        expect(options?.groupLabel).toBe('Add Decay EQ Mid automation lane');

        // Re-checking after the batch's own addAutomationLane executes must stay authorized
        automationStore.set({
            lanes: [
                {
                    id: mintedLaneId,
                    trackId: TRACK_ID,
                    parameterId: 'dutch-oven-1:decay_eq_2',
                    parameterName: 'Decay EQ Mid',
                    points: [],
                    objects: [],
                    visible: true,
                    enabled: true,
                    collapsed: false,
                    minValue: 0.25,
                    maxValue: 4,
                },
            ],
        });
        expect(options?.shouldExecute?.()).toBe(true);

        // A competing lane for the same target must still cancel the batch
        automationStore.set({
            lanes: [
                {
                    id: 'lane-competing',
                    trackId: TRACK_ID,
                    parameterId: 'dutch-oven-1:decay_eq_2',
                    parameterName: 'Decay EQ Mid',
                    points: [],
                    objects: [],
                    visible: true,
                    enabled: true,
                    collapsed: false,
                    minValue: 0.25,
                    maxValue: 4,
                },
            ],
        });
        expect(options?.shouldExecute?.()).toBe(false);
    });

    it('dispatches a recorded addAutomationLane action instead of the store use case when the base value exists', () => {
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [makeDutchOvenTrack({ mix: 1, decay_eq_2: 1.5 })],
        });
        automationStore.set({ lanes: [] });
        const actionSpy = vi.spyOn(commandUseCases, 'executeUserAppAction').mockResolvedValue();
        const addStoreSpy = vi.spyOn(automationUseCases, 'addAutomationLane').mockImplementation(() => {});

        addAutomationLaneWithBaseValue(TRACK_ID, 'dutch-oven-1:decay_eq_2', 'Decay EQ Mid');

        expect(addStoreSpy).not.toHaveBeenCalled();
        expect(actionSpy).toHaveBeenCalledTimes(1);
        const [action, options] = actionSpy.mock.calls[0]!;
        expect(action).toEqual({
            type: 'addAutomationLane',
            payload: {
                trackId: TRACK_ID,
                parameterId: 'dutch-oven-1:decay_eq_2',
                parameterName: 'Decay EQ Mid',
                laneId: expect.stringMatching(/^auto-/),
            },
        });
        expect(options?.shouldExecute?.()).toBe(true);
        expect(options?.shouldCommit?.()).toBe(true);
    });
});
