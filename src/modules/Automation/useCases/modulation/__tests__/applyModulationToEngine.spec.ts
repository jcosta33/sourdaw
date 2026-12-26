import { describe, it, expect, beforeEach, vi } from 'vitest';

type MockPluginParam = {
    id: string;
    minValue: number;
    maxValue: number;
    defaultValue: number;
    /** Optional so fixtures that predate the flag keep meaning "drivable". */
    automatable?: boolean;
};

type MockPluginDescriptor = {
    id: string;
    name: string;
    parameters: MockPluginParam[];
};

type MockTrackStoreValue = {
    tracks: Array<{
        id: string;
        automationMode?: 'read' | 'off';
        clips?: Array<{ id: string; startBeat: number; endBeat: number }>;
        devices: Array<{
            id: string;
            type: string;
            parameterValues: Record<string, number>;
        }>;
    }>;
} | null;

type UpdateDeviceParam = (trackId: string, deviceId: string, paramId: string, value: number) => void;
type GetPluginById = (pluginId: string) => MockPluginDescriptor | undefined;

const { mocks } = vi.hoisted(() => {
    const trackStore: { value: MockTrackStoreValue } = { value: null };
    return {
        mocks: {
            updateDeviceParam: vi.fn<UpdateDeviceParam>(),
            getPluginById: vi.fn<GetPluginById>(),
            trackStore,
            makeRecordingKey: vi.fn((trackId: string, parameterId: string) => `${trackId}::${parameterId}`),
        },
    };
});

vi.mock('#/modules/Arrangement/stores', () => ({
    trackStore: mocks.trackStore,
    resolveEligibleDeviceWriteTarget: (deviceId: string) => {
        const track = mocks.trackStore.value?.tracks.find((candidate) =>
            candidate.devices.some((device) => device.id === deviceId)
        );
        if (!track) {
            return { status: 'missing' };
        }
        return { status: 'eligible', trackId: track.id, deviceId };
    },
}));

vi.mock('../../automationRecording/makeKey', () => ({ makeKey: mocks.makeRecordingKey }));

import { configureUnlinkedModulationRestore } from '../../../__tests__/configureUnlinkedModulationRestore';
import { type AutomationLane } from '../../../models/Automation';
import { automationStore } from '../../../stores/automationStore';
import { modulationStore } from '../../../stores/modulationStore';
import { applyModulationToEngine } from '../applyModulationToEngine';
import { setModulationDependencies } from '../modulationDependencies';
import { readAppliedModulationValue } from '../readAppliedModulationValue';
import { resetModulationSlew } from '../resetModulationSlew';
import { revertMappingsToBase } from '../revertMappingsToBase';

function createAutomationLaneFixture(input: {
    id: string;
    trackId: string;
    parameterId: string;
    parameterName: string;
    value: number;
    minValue: number;
    maxValue: number;
    clipId?: string;
}): AutomationLane {
    return {
        id: input.id,
        trackId: input.trackId,
        clipId: input.clipId,
        parameterId: input.parameterId,
        parameterName: input.parameterName,
        points: [{ beat: 0, value: input.value, curve: 'linear', tension: 0 }],
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue: input.minValue,
        maxValue: input.maxValue,
    };
}

function createCutoffLane([id, parameterId, value, clipId]: [string, string, number, string?]): AutomationLane {
    return createAutomationLaneFixture({
        id,
        trackId: 't1',
        clipId,
        parameterId,
        parameterName: 'Cutoff',
        value,
        minValue: 0,
        maxValue: 1000,
    });
}

function getMockedPluginParamRange(deviceType: string, paramId: string) {
    const descriptor = mocks.getPluginById(deviceType);
    const paramDef = descriptor?.parameters.find((param: { id: string }) => param.id === paramId);
    if (!paramDef) {
        return null;
    }
    return {
        min: paramDef.minValue,
        max: paramDef.maxValue,
        defaultValue: paramDef.defaultValue,
        automatable: paramDef.automatable !== false,
    };
}

// Identity: every case in this file rides `builtin-filter/cutoff`,
// whose descriptor mock declares no type, and the assertions are on
// the continuous combined value. The stepped law has its own file.
function quantiseIdentity({ value }: { value: number }): number {
    return value;
}

describe('applyModulationToEngine', () => {
    beforeEach(() => {
        configureUnlinkedModulationRestore();
        // The slew map is module-level and survives across ticks; clear it so a
        // prior test's seeded value does not suppress the first write here.
        resetModulationSlew();
        // The automated-base path reads the real automationStore; start empty so
        // a leftover lane from a prior case does not leak into the next.
        automationStore.set({ lanes: [] });
        mocks.updateDeviceParam.mockReset();
        mocks.getPluginById.mockReset();
        mocks.makeRecordingKey.mockClear();
        setModulationDependencies({
            updateDeviceParam: mocks.updateDeviceParam,
            getPluginParamRange: getMockedPluginParamRange,
            quantiseValue: quantiseIdentity,
        });

        mocks.trackStore.value = {
            tracks: [
                {
                    id: 't1',
                    automationMode: 'read',
                    clips: [{ id: 'clip-1', startBeat: 0, endBeat: 4 }],
                    devices: [
                        {
                            id: 'd1',
                            type: 'builtin-filter',
                            parameterValues: { cutoff: 500 },
                        },
                    ],
                },
            ],
        };

        mocks.getPluginById.mockImplementation((pluginId: string) => {
            if (pluginId !== 'builtin-filter') {
                return undefined;
            }
            return {
                id: 'builtin-filter',
                name: 'Filter',
                parameters: [{ id: 'cutoff', minValue: 0, maxValue: 1000, defaultValue: 500 }],
            };
        });

        modulationStore.set({
            modulators: [
                {
                    id: 'lfo1',
                    name: 'LFO',
                    trackId: 't1',
                    kind: 'lfo',
                    config: { kind: 'lfo', waveform: 'sine', rate: 4, sync: true, phase: 0, depth: 1 },
                    mappings: [{ targetTrackId: 't1', targetDeviceId: 'd1', targetParamId: 'cutoff', amount: 0.5 }],
                    enabled: true,
                },
            ],
        });
    });

    it('writes base + modValue * amount * range to the engine without mutating the store', () => {
        applyModulationToEngine(1);

        expect(mocks.updateDeviceParam).toHaveBeenCalledTimes(1);
        const [trackId, deviceId, paramId, value] = mocks.updateDeviceParam.mock.calls[0]!;
        expect(trackId).toBe('t1');
        expect(deviceId).toBe('d1');
        expect(paramId).toBe('cutoff');
        expect(value).toBeCloseTo(1000);

        const tracks = mocks.trackStore.value?.tracks;
        expect(tracks?.[0]?.devices[0]?.parameterValues.cutoff).toBe(500);
    });

    it('reads the held delivered value and retires it on release, missing owner, and reset', () => {
        applyModulationToEngine(1);
        const delivered = mocks.updateDeviceParam.mock.calls[0]![3];
        applyModulationToEngine(1);
        expect(mocks.updateDeviceParam).toHaveBeenCalledTimes(1);
        expect(readAppliedModulationValue('t1', 'd1', 'cutoff')).toBe(delivered);
        expect(readAppliedModulationValue('other', 'd1', 'cutoff')).toBeUndefined();

        revertMappingsToBase([{ targetTrackId: 't1', targetDeviceId: 'd1', targetParamId: 'cutoff', amount: 0.5 }]);
        expect(readAppliedModulationValue('t1', 'd1', 'cutoff')).toBeUndefined();
        applyModulationToEngine(1);
        resetModulationSlew();
        expect(readAppliedModulationValue('t1', 'd1', 'cutoff')).toBeUndefined();
        applyModulationToEngine(1);
        mocks.trackStore.value = { tracks: [] };
        expect(readAppliedModulationValue('t1', 'd1', 'cutoff')).toBeUndefined();
        applyModulationToEngine(1);
        resetModulationSlew();
        expect(readAppliedModulationValue('t1', 'd1', 'cutoff')).toBeUndefined();
    });

    it('observes an automation write that overwrites a suppressed modulation write', () => {
        applyModulationToEngine(1);
        const delivered = mocks.updateDeviceParam.mock.calls[0]![3];
        const bases = new Map([['d1', new Map([['cutoff', 900]])]]);
        applyModulationToEngine(1, undefined, bases, { didWriteAutomation: () => false });
        expect(readAppliedModulationValue('t1', 'd1', 'cutoff')).toBe(delivered);

        applyModulationToEngine(1, undefined, bases, {
            didWriteAutomation: (deviceId, parameterId) => deviceId === 'd1' && parameterId === 'cutoff',
        });
        expect(mocks.updateDeviceParam).toHaveBeenCalledTimes(1);
        expect(readAppliedModulationValue('t1', 'd1', 'cutoff')).toBe(900);
    });

    it('retires a destination when no mapping is active on the next tick', () => {
        applyModulationToEngine(1);
        expect(readAppliedModulationValue('t1', 'd1', 'cutoff')).toBeDefined();
        modulationStore.set({ modulators: [] });
        applyModulationToEngine(1);
        expect(readAppliedModulationValue('t1', 'd1', 'cutoff')).toBeUndefined();
    });

    it('clamps the engine value inside the param range', () => {
        modulationStore.set({
            modulators: [
                {
                    id: 'lfo1',
                    name: 'LFO',
                    trackId: 't1',
                    kind: 'lfo',
                    config: { kind: 'lfo', waveform: 'sine', rate: 4, sync: true, phase: 0, depth: 10 },
                    mappings: [{ targetTrackId: 't1', targetDeviceId: 'd1', targetParamId: 'cutoff', amount: 1 }],
                    enabled: true,
                },
            ],
        });

        applyModulationToEngine(1);

        const [, , , value] = mocks.updateDeviceParam.mock.calls[0]!;
        expect(value).toBeLessThanOrEqual(1000);
        expect(value).toBeGreaterThanOrEqual(0);
    });

    it('clears the same slew state used by applyModulationToEngine', () => {
        applyModulationToEngine(1);
        expect(mocks.updateDeviceParam).toHaveBeenCalledTimes(1);
        const [, , , initialValue] = mocks.updateDeviceParam.mock.calls[0]!;
        expect(initialValue).toBeCloseTo(1000);

        mocks.updateDeviceParam.mockClear();
        mocks.trackStore.value = {
            tracks: [
                {
                    id: 't1',
                    devices: [
                        {
                            id: 'd1',
                            type: 'builtin-filter',
                            parameterValues: { cutoff: 200 },
                        },
                    ],
                },
            ],
        };
        modulationStore.set({
            modulators: [
                {
                    id: 'lfo1',
                    name: 'LFO',
                    trackId: 't1',
                    kind: 'lfo',
                    config: { kind: 'lfo', waveform: 'sine', rate: 4, sync: true, phase: 0, depth: 1 },
                    mappings: [{ targetTrackId: 't1', targetDeviceId: 'd1', targetParamId: 'cutoff', amount: 0 }],
                    enabled: true,
                },
            ],
        });

        resetModulationSlew();
        applyModulationToEngine(1);

        expect(mocks.updateDeviceParam).toHaveBeenCalledTimes(1);
        const [, , , resetValue] = mocks.updateDeviceParam.mock.calls[0]!;
        expect(resetValue).toBeCloseTo(200);
    });

    it('does nothing when the modulator is disabled', () => {
        const automationState = automationStore.value!;
        const laneSnapshot = automationState.lanes;
        const readLanes = vi.fn(() => laneSnapshot);
        Object.defineProperty(automationState, 'lanes', { get: readLanes });
        const state = modulationStore.value!;
        modulationStore.set({
            ...state,
            modulators: state.modulators.map((m) => ({ ...m, enabled: false })),
        });

        applyModulationToEngine(1);
        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
        expect(readLanes).not.toHaveBeenCalled();
    });

    it('skips mappings whose target track/device/param cannot be resolved', () => {
        modulationStore.set({
            modulators: [
                {
                    id: 'lfo1',
                    name: 'LFO',
                    trackId: 't1',
                    kind: 'lfo',
                    config: { kind: 'lfo', waveform: 'sine', rate: 4, sync: true, phase: 0, depth: 1 },
                    mappings: [
                        { targetTrackId: 'missing', targetDeviceId: 'd1', targetParamId: 'cutoff', amount: 0.5 },
                        { targetTrackId: 't1', targetDeviceId: 'missing', targetParamId: 'cutoff', amount: 0.5 },
                        { targetTrackId: 't1', targetDeviceId: 'd1', targetParamId: 'missing', amount: 0.5 },
                    ],
                    enabled: true,
                },
            ],
        });

        applyModulationToEngine(1);
        expect(mocks.updateDeviceParam).not.toHaveBeenCalled();
    });

    // #4786: a disabled lane writes nothing (applyAutomation's `enabled` gate),
    // so the base a modulator combines onto is the persisted device value —
    // never the disabled curve's.
    it('does not let a disabled automation lane set the base a modulator combines onto', () => {
        // amount 0 isolates the base: the written value IS whichever base the
        // lane index resolved.
        automationStore.set({
            lanes: [{ ...createCutoffLane(['lane-cutoff', 'd1:cutoff', 800]), enabled: false }],
        });
        modulationStore.set({
            modulators: [
                {
                    id: 'lfo1',
                    name: 'LFO',
                    trackId: 't1',
                    kind: 'lfo',
                    config: { kind: 'lfo', waveform: 'sine', rate: 4, sync: true, phase: 0, depth: 1 },
                    mappings: [{ targetTrackId: 't1', targetDeviceId: 'd1', targetParamId: 'cutoff', amount: 0 }],
                    enabled: true,
                },
            ],
        });

        applyModulationToEngine(1);

        expect(mocks.updateDeviceParam).toHaveBeenCalledTimes(1);
        // The disabled lane sits at 800; only the persisted 500 may answer.
        expect(mocks.updateDeviceParam.mock.calls[0]?.[3]).toBeCloseTo(500);
    });

    it('does not ride a device-param modulation on a track-level gain lane that shares the bare id', () => {
        // A track-level gain lane carries the bare id 'gain' (normalized 0..1,
        // converted dB→linear / pan-remapped before a *track* engine setter),
        // while the modulation targets a *device* 'gain' param written verbatim.
        // The two merely share a string id; the track lane must NOT become the
        // base, or a normalized 0..1 value rides the device write in wrong units.
        mocks.trackStore.value = {
            tracks: [
                {
                    id: 't1',
                    automationMode: 'read',
                    clips: [],
                    devices: [{ id: 'd1', type: 'builtin-gainer', parameterValues: { gain: 0.5 } }],
                },
            ],
        };
        mocks.getPluginById.mockImplementation((pluginId: string) =>
            pluginId === 'builtin-gainer'
                ? {
                      id: 'builtin-gainer',
                      name: 'Gainer',
                      parameters: [{ id: 'gain', minValue: 0, maxValue: 1, defaultValue: 0.5 }],
                  }
                : undefined
        );
        // Track-level gain lane parked at the range top (would be base=1 under the bug).
        automationStore.set({
            lanes: [
                createAutomationLaneFixture({
                    id: 'lane-track-gain',
                    trackId: 't1',
                    parameterId: 'gain',
                    parameterName: 'Volume',
                    value: 1,
                    minValue: 0,
                    maxValue: 1,
                }),
            ],
        });
        // amount 0 → delta 0, so the engine value equals the base exactly.
        modulationStore.set({
            modulators: [
                {
                    id: 'lfo1',
                    name: 'LFO',
                    trackId: 't1',
                    kind: 'lfo',
                    config: { kind: 'lfo', waveform: 'sine', rate: 4, sync: true, phase: 0, depth: 1 },
                    mappings: [{ targetTrackId: 't1', targetDeviceId: 'd1', targetParamId: 'gain', amount: 0 }],
                    enabled: true,
                },
            ],
        });

        applyModulationToEngine(1);

        // Base must be the device's persisted param value (0.5), not the
        // track-gain lane's 1. Under the bug it would write 1.
        const [, , , value] = mocks.updateDeviceParam.mock.calls[0]!;
        expect(value).toBeCloseTo(0.5);
    });

    it.each(['d1:cutoff', 'builtin-filter:cutoff'])('indexes device automation lane %s once', (parameterId) => {
        const mapping = { targetTrackId: 't1', targetDeviceId: 'd1', targetParamId: 'cutoff', amount: 0 };
        automationStore.set({
            lanes: [
                createAutomationLaneFixture({
                    id: 'lane-device-cutoff',
                    trackId: 't1',
                    parameterId,
                    parameterName: 'Filter Cutoff',
                    value: 800,
                    minValue: 0,
                    maxValue: 1000,
                }),
            ],
        });
        const automationState = automationStore.value!;
        const laneSnapshot = automationState.lanes;
        const readLanes = vi.fn(() => laneSnapshot);
        Object.defineProperty(automationState, 'lanes', { get: readLanes });
        modulationStore.set({
            modulators: [
                {
                    id: 'lfo1',
                    name: 'LFO',
                    trackId: 't1',
                    kind: 'lfo',
                    config: { kind: 'lfo', waveform: 'sine', rate: 4, sync: true, phase: 0, depth: 1 },
                    mappings: [mapping, mapping],
                    enabled: true,
                },
            ],
        });

        applyModulationToEngine(1);

        const [, , , value] = mocks.updateDeviceParam.mock.calls[0]!;
        expect(value).toBeCloseTo(800);
        expect(readLanes).toHaveBeenCalledTimes(4);
        applyModulationToEngine(2);
        expect(mocks.makeRecordingKey).toHaveBeenCalledTimes(1);
    });

    it.each([
        [
            'track and clip',
            createCutoffLane(['track-lane', 'd1:cutoff', 200]),
            createCutoffLane(['clip-lane', 'd1:cutoff', 800, 'clip-1']),
        ],
        [
            'legacy and canonical',
            createCutoffLane(['legacy-lane', 'builtin-filter:cutoff', 200]),
            createCutoffLane(['canonical-lane', 'd1:cutoff', 800]),
        ],
    ])('restates the later %s lane after only the earlier lane changes', (_name, earlierLane, laterLane) => {
        automationStore.set({ lanes: [earlierLane, laterLane] });
        const state = modulationStore.value!;
        modulationStore.set({
            ...state,
            modulators: state.modulators.map((modulator) => ({
                ...modulator,
                mappings: modulator.mappings.map((mapping) => ({ ...mapping, amount: 0 })),
            })),
        });

        applyModulationToEngine(1);

        expect(mocks.updateDeviceParam.mock.calls[0]?.[3]).toBeCloseTo(800);

        mocks.updateDeviceParam.mockClear();
        automationStore.set({
            lanes: [{ ...earlierLane, points: [{ beat: 0, value: 400, curve: 'linear', tension: 0 }] }, laterLane],
        });
        applyModulationToEngine(2);

        expect(mocks.updateDeviceParam).toHaveBeenCalledTimes(1);
        expect(mocks.updateDeviceParam.mock.calls[0]?.[3]).toBeCloseTo(800);
    });

    describe('automated base agrees with what applyAutomation wrote', () => {
        function seedAutomatedAndModulatedCutoff(): void {
            mocks.getPluginById.mockImplementation((deviceType: string) =>
                deviceType === 'builtin-filter'
                    ? {
                          id: 'builtin-filter',
                          name: 'Filter',
                          parameters: [{ id: 'cutoff', minValue: 0, maxValue: 1000, defaultValue: 500 }],
                      }
                    : undefined
            );
            automationStore.set({ lanes: [createCutoffLane(['lane-cutoff', 'd1:cutoff', 800])] });
            // amount 0 → delta 0, so the written value IS the base the modulator
            // resolved. That makes the base the only thing under test.
            modulationStore.set({
                modulators: [
                    {
                        id: 'lfo1',
                        name: 'LFO',
                        trackId: 't1',
                        kind: 'lfo',
                        config: { kind: 'lfo', waveform: 'sine', rate: 4, sync: true, phase: 0, depth: 1 },
                        mappings: [{ targetTrackId: 't1', targetDeviceId: 'd1', targetParamId: 'cutoff', amount: 0 }],
                        enabled: true,
                    },
                ],
            });
        }

        it('uses the slewed value applyAutomation applied, not a freshly recomputed raw curve value', () => {
            seedAutomatedAndModulatedCutoff();

            // What applyAutomation actually wrote to the engine this tick: the
            // slewed value, still gliding toward the 800 the curve reads. Both
            // writers hit the same param in the same tick, so modulation must
            // build on this, not on the raw 800 the curve would give.
            applyModulationToEngine(1, undefined, new Map([['d1', new Map([['cutoff', 620]])]]));

            expect(mocks.updateDeviceParam).toHaveBeenCalledTimes(1);
            expect(mocks.updateDeviceParam.mock.calls[0]?.[3]).toBeCloseTo(620);
        });

        it('falls back to the raw curve value when automation applied nothing for that param', () => {
            seedAutomatedAndModulatedCutoff();

            applyModulationToEngine(1, undefined, new Map());

            expect(mocks.updateDeviceParam).toHaveBeenCalledTimes(1);
            expect(mocks.updateDeviceParam.mock.calls[0]?.[3]).toBeCloseTo(800);
        });
    });

    // #4684: indexAutomatedBases must gate and read a clip-owned device lane
    // on the SAME compensated beat applyAutomation used for that track, not
    // the raw playhead — otherwise it contributes a value applyAutomation
    // itself never wrote this tick (or misses one it did).
    describe('gates and reads on the compensated device read beat, not the playhead', () => {
        // amount 0 isolates the base under test: target = base + 0, so the
        // written value IS whichever base indexAutomatedBases resolved.
        function seedClipOwnedCutoffAfterCompensatedStart(): void {
            mocks.trackStore.value = {
                tracks: [
                    {
                        id: 't1',
                        automationMode: 'read',
                        clips: [{ id: 'clip-1', startBeat: 4, endBeat: 8 }],
                        devices: [{ id: 'd1', type: 'builtin-filter', parameterValues: { cutoff: 500 } }],
                    },
                ],
            };
            automationStore.set({ lanes: [createCutoffLane(['lane-cutoff', 'd1:cutoff', 800, 'clip-1'])] });
            modulationStore.set({
                modulators: [
                    {
                        id: 'lfo1',
                        name: 'LFO',
                        trackId: 't1',
                        kind: 'lfo',
                        config: { kind: 'lfo', waveform: 'sine', rate: 4, sync: true, phase: 0, depth: 1 },
                        mappings: [{ targetTrackId: 't1', targetDeviceId: 'd1', targetParamId: 'cutoff', amount: 0 }],
                        enabled: true,
                    },
                ],
            });
        }

        it('reads the persisted device base when the compensated read beat is still before the clip start', () => {
            seedClipOwnedCutoffAfterCompensatedStart();
            // Playhead 4.25, 0.25s compensation at 120 BPM: compensated beat
            // 3.75, still before the clip's startBeat 4 — applyAutomation
            // itself wrote nothing for this param this tick either.
            const readBeats = new Map([['t1', 3.75]]);

            applyModulationToEngine(4.25, undefined, new Map(), { deviceReadBeats: readBeats });

            expect(mocks.updateDeviceParam).toHaveBeenCalledTimes(1);
            const [trackId, deviceId, paramId, value] = mocks.updateDeviceParam.mock.calls[0]!;
            expect(trackId).toBe('t1');
            expect(deviceId).toBe('d1');
            expect(paramId).toBe('cutoff');
            expect(value).toBeCloseTo(500);
        });

        it('reads the clip-owned curve once the compensated read beat has crossed into the clip', () => {
            seedClipOwnedCutoffAfterCompensatedStart();
            // Playhead 4.6, compensated beat 4.1 — inside [4, 8].
            const readBeats = new Map([['t1', 4.1]]);

            applyModulationToEngine(4.6, undefined, new Map(), { deviceReadBeats: readBeats });

            expect(mocks.updateDeviceParam).toHaveBeenCalledTimes(1);
            expect(mocks.updateDeviceParam.mock.calls[0]?.[3]).toBeCloseTo(800);
        });

        it('falls back to gating at the playhead beat when no read-beat map is passed (existing callers)', () => {
            seedClipOwnedCutoffAfterCompensatedStart();

            applyModulationToEngine(4.25);

            expect(mocks.updateDeviceParam).toHaveBeenCalledTimes(1);
            expect(mocks.updateDeviceParam.mock.calls[0]?.[3]).toBeCloseTo(800);
        });

        it('reads the curve at the compensated read beat, not the playhead beat, once both are past the clip start', () => {
            mocks.trackStore.value = {
                tracks: [
                    {
                        id: 't1',
                        automationMode: 'read',
                        clips: [{ id: 'clip-1', startBeat: 4, endBeat: 8 }],
                        devices: [{ id: 'd1', type: 'builtin-filter', parameterValues: { cutoff: 500 } }],
                    },
                ],
            };
            automationStore.set({
                lanes: [
                    {
                        ...createCutoffLane(['lane-cutoff', 'd1:cutoff', 800, 'clip-1']),
                        // Steps from 800 to 200 at beat 5, so a read at the
                        // compensated beat (still on the 800 segment) and a
                        // read at the playhead beat (past the step) disagree.
                        points: [
                            { beat: 4, value: 800, curve: 'step', tension: 0 },
                            { beat: 5, value: 200, curve: 'linear', tension: 0 },
                        ],
                    },
                ],
            });
            modulationStore.set({
                modulators: [
                    {
                        id: 'lfo1',
                        name: 'LFO',
                        trackId: 't1',
                        kind: 'lfo',
                        config: { kind: 'lfo', waveform: 'sine', rate: 4, sync: true, phase: 0, depth: 1 },
                        mappings: [{ targetTrackId: 't1', targetDeviceId: 'd1', targetParamId: 'cutoff', amount: 0 }],
                        enabled: true,
                    },
                ],
            });
            // Playhead 5.5 is past the step to 200 at beat 5, but the
            // compensated read beat 4.1 is still on the pre-step 800 segment —
            // applyAutomation itself wrote 800 for this track this tick
            // (#4684), so indexAutomatedBases must resolve the same value.
            const readBeats = new Map([['t1', 4.1]]);

            applyModulationToEngine(5.5, undefined, new Map(), { deviceReadBeats: readBeats });

            expect(mocks.updateDeviceParam).toHaveBeenCalledTimes(1);
            expect(mocks.updateDeviceParam.mock.calls[0]?.[3]).toBeCloseTo(800);
        });
    });

    // #4790: the base a modulator combines onto reads the per-track compensated
    // device read beat (#4684's map), but the modulator phase itself evaluated
    // at the raw playhead — a tempo-synced LFO ran D beats early relative to
    // the automation curve and the audio beneath it. The phase must read the
    // same beat the base read for that target track.
    describe('modulator phase rides the compensated device read beat, not the playhead', () => {
        // Square LFO, period 4: high on [0, 2), low on [2, 4). With amount 0.5
        // over the 0..1000 cutoff range the delta is 500 per unit of depth on
        // the persisted 500 base, so the written value reads the phase
        // directly: 1000 high half, 500 low half.
        function seedSquareLfo(): void {
            modulationStore.set({
                modulators: [
                    {
                        id: 'lfo1',
                        name: 'LFO',
                        trackId: 't1',
                        kind: 'lfo',
                        config: { kind: 'lfo', waveform: 'square', rate: 4, sync: true, phase: 0, depth: 1 },
                        mappings: [{ targetTrackId: 't1', targetDeviceId: 'd1', targetParamId: 'cutoff', amount: 0.5 }],
                        enabled: true,
                    },
                ],
            });
        }

        it('lands a square LFO edge at the compensated read beat, not the playhead', () => {
            seedSquareLfo();
            // Playhead 2.5 is past the square's falling edge at beat 2 (low
            // half); the compensated read beat 1.5 (1 beat of PDC at this
            // tempo) is still before it (high half).
            const readBeats = new Map([['t1', 1.5]]);

            applyModulationToEngine(2.5, undefined, new Map(), { deviceReadBeats: readBeats });

            expect(mocks.updateDeviceParam).toHaveBeenCalledTimes(1);
            expect(mocks.updateDeviceParam.mock.calls[0]?.[3]).toBeCloseTo(1000);
        });

        it('keeps the playhead clock for a track whose read beat equals it (no compensation)', () => {
            seedSquareLfo();
            const readBeats = new Map([['t1', 2.5]]);

            applyModulationToEngine(2.5, undefined, new Map(), { deviceReadBeats: readBeats });

            expect(mocks.updateDeviceParam).toHaveBeenCalledTimes(1);
            expect(mocks.updateDeviceParam.mock.calls[0]?.[3]).toBeCloseTo(500);
        });

        it('keeps the playhead clock when no read-beat map is passed (existing callers)', () => {
            seedSquareLfo();

            applyModulationToEngine(2.5);

            expect(mocks.updateDeviceParam).toHaveBeenCalledTimes(1);
            expect(mocks.updateDeviceParam.mock.calls[0]?.[3]).toBeCloseTo(500);
        });

        it('keeps the playhead clock for a track the map has no entry for', () => {
            seedSquareLfo();
            const readBeats = new Map([['other-track', 1.5]]);

            applyModulationToEngine(2.5, undefined, new Map(), { deviceReadBeats: readBeats });

            expect(mocks.updateDeviceParam).toHaveBeenCalledTimes(1);
            expect(mocks.updateDeviceParam.mock.calls[0]?.[3]).toBeCloseTo(500);
        });
    });
});
