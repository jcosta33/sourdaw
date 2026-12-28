import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { registerCompoundModulationRestore } from '#/app/registerCompoundModulationRestore';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';
import { defaultTrackState, trackStore, type Track } from '#/modules/Arrangement/stores';
import {
    createTrack,
    getPluginById,
    quantiseDeviceParameterValue,
    setTrackStoreState,
} from '#/modules/Arrangement/useCases';
import * as AudioEngine from '#/modules/AudioEngine/useCases';
import { initEngineDeviceCollaborators, readAudioEngine } from '#/modules/AudioEngine/useCases';
import { automationStore, modulationStore } from '#/modules/Automation/stores';
import {
    applyModulationToEngine,
    readActiveModulationValue,
    setModulationDependencies,
    updateModulator,
} from '#/modules/Automation/useCases';

import { GlutenInstance, initSync } from '../../../../../../../public/wasm/daw-dsp/daw_dsp.js';
import { setGestureClockSource } from '../../../../stores/gestureClockSource';
import { tempoMapStore } from '../../../../stores/tempoMapStore';
import { defaultTransportState, transportStore } from '../../../../stores/transportStore';
import { applyTickAutomationAndModulation } from '../../../playheadScheduler/applyTickAutomationAndModulation';
import { schedulerSession } from '../../../playheadScheduler/schedulerSession';
import { stopPlayheadScheduler } from '../../../playheadScheduler/stopPlayheadScheduler';
import {
    appliedAutomationBases,
    clearAppliedAutomationBases,
    reassertedModulationLeaves,
} from '../appliedAutomationBases';
import { applyAutomation } from '../applyAutomation';
import { readAppliedAutomationValue } from '../readAppliedAutomationValue';
import { readOwnedAppliedAutomationValue } from '../readOwnedAppliedAutomationValue';

registerDeviceEnginePorts();

const TRACK_ID = 'gluten-bus';
const DEVICE_ID = 'gluten-1';
function baseParameters() {
    return { amount: 25, threshold: -20, ratio: 3, autoMakeup: 0, mix: 1 };
}

const BASE = baseParameters();
const SAMPLE_RATE = 48_000;
const BLOCK = 128;
const BLOCKS = 750;
let memory: WebAssembly.Memory;
let epoch = 0;

beforeAll(() => {
    const bytes = readFileSync(resolve(process.cwd(), 'public/wasm/daw-dsp/daw_dsp_bg.wasm'));
    memory = initSync({ module: new WebAssembly.Module(bytes) }).memory;
});

function render(writes: readonly (readonly [string, number])[]): number {
    const engine = new GlutenInstance(SAMPLE_RATE);
    for (const [name, value] of writes) {
        engine.set_param(
            name.replaceAll(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
            value
        );
    }
    let energy = 0;
    let measured = 0;
    for (let block = 0; block < BLOCKS; block++) {
        const left = new Float32Array(memory.buffer, engine.get_input_left_ptr(), BLOCK);
        const right = new Float32Array(memory.buffer, engine.get_input_right_ptr(), BLOCK);
        for (let frame = 0; frame < BLOCK; frame++) {
            const time = (block * BLOCK + frame) / SAMPLE_RATE;
            left[frame] = 0.5 * Math.sin(2 * Math.PI * 1000 * time);
            right[frame] = left[frame]!;
        }
        const output = engine.process(BLOCK);
        if (block >= BLOCKS / 2) {
            for (const sample of new Float32Array(memory.buffer, output, BLOCK)) {
                energy += sample * sample;
                measured++;
            }
        }
    }
    engine.free();
    return 10 * Math.log10(energy / measured);
}

function lane(param: string, value: number, minValue: number, maxValue: number) {
    return {
        id: `lane-${param}`,
        trackId: TRACK_ID,
        parameterId: `${DEVICE_ID}:${param}`,
        parameterName: param,
        points: [{ id: `point-${param}`, beat: 0, value, curve: 'step' as const, tension: 0 }],
        objects: [],
        visible: true,
        enabled: true,
        collapsed: false,
        minValue,
        maxValue,
    };
}

function track(): Track {
    return {
        ...createTrack({ id: TRACK_ID, name: 'Bus', kind: 'bus' }),
        automationMode: 'read',
        devices: [
            {
                id: DEVICE_ID,
                name: 'Gluten',
                type: 'gluten',
                bypassed: false,
                parameterValues: baseParameters(),
            },
        ],
    };
}

const baseline = Object.entries(BASE);

describe('Gluten Amount automation release', () => {
    let writes: [string, number][];
    beforeEach(() => {
        epoch++;
        schedulerSession.generation++;
        setGestureClockSource({ getAudioTimeSeconds: () => 0, readNativeCursorBeats: () => null });
        registerCompoundModulationRestore();
        fillAudioEngineToken();
        Object.assign(readAudioEngine().context, createMockAudioContext());
        initEngineDeviceCollaborators();
        tempoMapStore.set({ changes: [{ id: 'tempo-0', beat: 0, tempo: 120, curve: 'instant' }] });
        transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120 });
        setTrackStoreState({ ...defaultTrackState, tracks: [track()] });
        automationStore.set({ lanes: [lane('amount', 80, 0, 100)] });
        writes = [...baseline];
        vi.spyOn(readAudioEngine(), 'updateDeviceParam').mockImplementation((_trackId, _deviceId, paramId, value) => {
            writes.push([paramId, value]);
        });
    });
    afterEach(() => {
        vi.restoreAllMocks();
        readAudioEngine().setUseCaseDeviceCollaborators(null);
        setTrackStoreState(structuredClone(defaultTrackState));
        automationStore.set({ lanes: [] });
        modulationStore.set({ modulators: [] });
        clearAppliedAutomationBases();
    });

    function configureModulation(): void {
        setModulationDependencies({
            updateDeviceParam: (_trackId, _deviceId, name, value) => {
                writes.push([name, value]);
            },
            getPluginParamRange: (deviceType, paramId) => {
                const parameter = getPluginById(deviceType)?.parameters.find((item) => item.id === paramId);
                if (!parameter) {
                    return null;
                }
                return {
                    min: parameter.minValue,
                    max: parameter.maxValue,
                    defaultValue: parameter.defaultValue,
                    automatable: parameter.automatable,
                };
            },
            quantiseValue: quantiseDeviceParameterValue,
        });
    }

    it('restores linked controls when Amount loses its last point', () => {
        const amount = lane('amount', 80, 0, 100);
        const threshold = lane('threshold', -12, -60, 0);
        automationStore.set({ lanes: [amount, threshold] });
        applyAutomation(1);
        automationStore.set({ lanes: [{ ...amount, points: [] }, threshold] });
        applyAutomation(1);
        applyAutomation(1);
        expect(render(writes)).toBeCloseTo(render([...baseline, ['threshold', -12]]), 5);
        expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues).toEqual(BASE);
    });

    it('restores linked controls when Amount follower loses its source material', () => {
        const source = { ...lane('source', 80, 0, 100), enabled: false };
        const amount = { ...lane('amount', 0, 0, 100), points: [], linkedLaneId: source.id };
        const threshold = lane('threshold', -12, -60, 0);
        automationStore.set({ lanes: [source, amount, threshold] });
        applyAutomation(1);
        automationStore.set({ lanes: [{ ...source, points: [] }, amount, threshold] });
        applyAutomation(1);
        applyAutomation(1);
        expect(render(writes)).toBeCloseTo(render([...baseline, ['threshold', -12]]), 5);
        expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues).toEqual(BASE);
    });

    it('hands Amount to another surviving flat driver after material loss', () => {
        const earlier = {
            ...lane('amount', 40, 0, 100),
            points: [
                { id: 'a', beat: 0, value: 40, curve: 'step' as const, tension: 0 },
                { id: 'b', beat: 8, value: 40, curve: 'step' as const, tension: 0 },
            ],
        };
        const later = {
            ...lane('amount', 80, 0, 100),
            id: 'later-amount',
            parameterId: 'gluten:amount',
            points: [
                { id: 'c', beat: 0, value: 80, curve: 'step' as const, tension: 0 },
                { id: 'd', beat: 8, value: 80, curve: 'step' as const, tension: 0 },
            ],
        };
        automationStore.set({ lanes: [earlier, later] });
        applyAutomation(1);
        automationStore.set({ lanes: [earlier, { ...later, points: [] }] });
        applyAutomation(1);
        applyAutomation(1);
        expect(render(writes)).toBeCloseTo(render([...baseline, ['amount', 40]]), 5);
    });

    it('reasserts a surviving Amount and its independently driven Threshold once', () => {
        const earlier = {
            ...lane('amount', 40, 0, 100),
            points: [
                { id: 'a', beat: 0, value: 40, curve: 'step' as const, tension: 0 },
                { id: 'b', beat: 8, value: 40, curve: 'step' as const, tension: 0 },
            ],
        };
        const later = {
            ...lane('amount', 80, 0, 100),
            id: 'later-amount',
            parameterId: 'gluten:amount',
            points: [
                { id: 'c', beat: 0, value: 80, curve: 'step' as const, tension: 0 },
                { id: 'd', beat: 8, value: 80, curve: 'step' as const, tension: 0 },
            ],
        };
        const threshold = lane('threshold', -12, -60, 0);
        automationStore.set({ lanes: [earlier, later, threshold] });
        applyAutomation(1);
        automationStore.set({ lanes: [earlier, { ...later, points: [] }, threshold] });
        const beforeRelease = writes.length;
        const beforeSequence = readAppliedAutomationValue(DEVICE_ID, 'amount')?.writeSequence ?? 0;
        applyAutomation(1);
        expect(readAppliedAutomationValue(DEVICE_ID, 'amount')?.writeSequence).toBeGreaterThan(beforeSequence);
        expect(writes.slice(beforeRelease)).toEqual([
            ['amount', 40],
            ['threshold', -12],
        ]);
        const afterRelease = writes.length;
        applyAutomation(1);
        expect(writes.slice(afterRelease)).toEqual([]);
        expect(render(writes)).toBeCloseTo(render([...baseline, ['amount', 40], ['threshold', -12]]), 5);
    });

    it('hands a surviving Amount and Threshold back when the later lane is disabled', () => {
        const earlier = {
            ...lane('amount', 40, 0, 100),
            points: [
                { id: 'a', beat: 0, value: 40, curve: 'step' as const, tension: 0 },
                { id: 'b', beat: 8, value: 40, curve: 'step' as const, tension: 0 },
            ],
        };
        const later = {
            ...lane('amount', 80, 0, 100),
            id: 'later-amount',
            parameterId: 'gluten:amount',
            points: [
                { id: 'c', beat: 0, value: 80, curve: 'step' as const, tension: 0 },
                { id: 'd', beat: 8, value: 80, curve: 'step' as const, tension: 0 },
            ],
        };
        const threshold = lane('threshold', -12, -60, 0);
        automationStore.set({ lanes: [earlier, later, threshold] });
        applyAutomation(1);
        automationStore.set({ lanes: [earlier, { ...later, enabled: false }, threshold] });
        const beforeRelease = writes.length;
        const beforeSequence = readAppliedAutomationValue(DEVICE_ID, 'amount')?.writeSequence ?? 0;
        applyAutomation(1);
        expect(readAppliedAutomationValue(DEVICE_ID, 'amount')?.writeSequence).toBeGreaterThan(beforeSequence);
        expect(writes.slice(beforeRelease)).toEqual([
            ['amount', 40],
            ['threshold', -12],
        ]);
        const afterRelease = writes.length;
        applyAutomation(1);
        expect(writes.slice(afterRelease)).toEqual([]);
        expect(render(writes)).toBeCloseTo(render([...baseline, ['amount', 40], ['threshold', -12]]), 5);
    });

    it('hands a surviving Amount and Threshold back when the later lane is deleted', () => {
        const earlier = {
            ...lane('amount', 40, 0, 100),
            points: [
                { id: 'a', beat: 0, value: 40, curve: 'step' as const, tension: 0 },
                { id: 'b', beat: 8, value: 40, curve: 'step' as const, tension: 0 },
            ],
        };
        const later = {
            ...lane('amount', 80, 0, 100),
            id: 'later-amount',
            parameterId: 'gluten:amount',
            points: [
                { id: 'c', beat: 0, value: 80, curve: 'step' as const, tension: 0 },
                { id: 'd', beat: 8, value: 80, curve: 'step' as const, tension: 0 },
            ],
        };
        const threshold = lane('threshold', -12, -60, 0);
        automationStore.set({ lanes: [earlier, later, threshold] });
        applyAutomation(1);
        automationStore.set({ lanes: [earlier, threshold] });
        const beforeRelease = writes.length;
        const beforeSequence = readAppliedAutomationValue(DEVICE_ID, 'amount')?.writeSequence ?? 0;
        applyAutomation(1);
        expect(readAppliedAutomationValue(DEVICE_ID, 'amount')?.writeSequence).toBeGreaterThan(beforeSequence);
        expect(writes.slice(beforeRelease)).toEqual([
            ['amount', 40],
            ['threshold', -12],
        ]);
        const afterRelease = writes.length;
        applyAutomation(1);
        expect(writes.slice(afterRelease)).toEqual([]);
        expect(render(writes)).toBeCloseTo(render([...baseline, ['amount', 40], ['threshold', -12]]), 5);
    });

    it('keeps a surviving carried Amount handback on the Web fallback only', () => {
        const earlier = {
            ...lane('amount', 40, 0, 100),
            points: [
                { id: 'a', beat: 0, value: 40, curve: 'step' as const, tension: 0 },
                { id: 'b', beat: 8, value: 40, curve: 'step' as const, tension: 0 },
            ],
        };
        const later = {
            ...lane('amount', 80, 0, 100),
            id: 'later-amount',
            parameterId: 'gluten:amount',
            points: [
                { id: 'c', beat: 0, value: 80, curve: 'step' as const, tension: 0 },
                { id: 'd', beat: 8, value: 80, curve: 'step' as const, tension: 0 },
            ],
        };
        const threshold = lane('threshold', -12, -60, 0);
        automationStore.set({ lanes: [earlier, later, threshold] });
        applyAutomation(1);
        configureModulation();
        modulationStore.set({
            modulators: [
                {
                    id: 'threshold-lfo',
                    name: 'LFO',
                    trackId: TRACK_ID,
                    kind: 'lfo',
                    config: { kind: 'lfo', waveform: 'sine', rate: 4, sync: true, phase: 0, depth: 1 },
                    mappings: [
                        { targetTrackId: TRACK_ID, targetDeviceId: DEVICE_ID, targetParamId: 'threshold', amount: 0 },
                    ],
                    enabled: true,
                },
            ],
        });
        applyModulationToEngine(1, epoch, appliedAutomationBases);
        automationStore.set({ lanes: [earlier, { ...later, points: [] }, threshold] });
        vi.spyOn(AudioEngine, 'isDeviceCarriedByNativeSession').mockReturnValue(true);
        const fallback = vi.spyOn(AudioEngine, 'holdWebFallbackDeviceParam').mockImplementation(() => {});
        const batch = vi.spyOn(AudioEngine, 'updateDeviceParameters');
        const beforeSequence = readAppliedAutomationValue(DEVICE_ID, 'amount')?.writeSequence ?? 0;
        applyAutomation(1);
        expect(readAppliedAutomationValue(DEVICE_ID, 'amount')?.writeSequence).toBeGreaterThan(beforeSequence);
        expect(reassertedModulationLeaves.get(DEVICE_ID)?.has('threshold') ?? false).toBe(false);
        expect(fallback.mock.calls).toEqual([
            [TRACK_ID, DEVICE_ID, 'amount', 40],
            [TRACK_ID, DEVICE_ID, 'threshold', -12],
        ]);
        expect(batch).not.toHaveBeenCalled();
    });

    it('restores explicit threshold and ratio after Amount stops driving', () => {
        const expected = render(baseline);
        expect(render(baseline)).toBeCloseTo(expected, 5);
        applyAutomation(0);
        expect(Math.abs(render(writes) - expected)).toBeGreaterThan(0.1);
        automationStore.set({ lanes: [{ ...lane('amount', 80, 0, 100), enabled: false }] });
        applyAutomation(1);
        expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues).toEqual(BASE);
        expect(render(writes)).toBeCloseTo(expected, 5);
    });

    it('preserves a flat driven threshold when Amount stops driving', () => {
        applyAutomation(0);
        const amountLane = lane('amount', 80, 0, 100);
        const thresholdLane = lane('threshold', -12, -60, 0);
        automationStore.set({ lanes: [amountLane, thresholdLane] });
        applyAutomation(1);
        const active: [string, number][] = [...baseline, ['amount', 80], ['threshold', -12]];
        expect(render(writes)).toBeCloseTo(render(active), 5);
        automationStore.set({ lanes: [{ ...amountLane, enabled: false }, thresholdLane] });
        applyAutomation(2);
        const expected: [string, number][] = [...baseline, ['threshold', -12]];
        expect(render(writes)).toBeCloseTo(render(expected), 5);
        const countAfterRelease = writes.length;
        applyAutomation(3);
        expect(writes.slice(countAfterRelease).some(([name]) => name === 'threshold')).toBe(false);
        expect(render(writes)).toBeCloseTo(render(expected), 5);
    });
    it('retains steady threshold modulation when Amount releases as threshold automation starts', () => {
        configureModulation();
        modulationStore.set({
            modulators: [
                {
                    id: 'lfo-threshold',
                    name: 'Threshold',
                    trackId: TRACK_ID,
                    kind: 'lfo',
                    config: { kind: 'lfo', waveform: 'sine', rate: 4, sync: true, phase: 0, depth: 1 },
                    mappings: [
                        {
                            targetTrackId: TRACK_ID,
                            targetDeviceId: DEVICE_ID,
                            targetParamId: 'threshold',
                            amount: 8 / 60,
                        },
                    ],
                    enabled: true,
                },
            ],
        });
        applyTickAutomationAndModulation(1, epoch);
        const amountLane = lane('amount', 80, 0, 100);
        automationStore.set({ lanes: [{ ...amountLane, enabled: false }, lane('threshold', -20, -60, 0)] });
        applyTickAutomationAndModulation(1, epoch);
        const expected: [string, number][] = [...baseline, ['threshold', -12]];
        expect(render(writes)).toBeCloseTo(render(expected), 5);
        expect(readActiveModulationValue(TRACK_ID, DEVICE_ID, 'threshold')).toBeCloseTo(-12, 5);
        applyTickAutomationAndModulation(1, epoch);
        expect(render(writes)).toBeCloseTo(render(expected), 5);
        expect(readActiveModulationValue(TRACK_ID, DEVICE_ID, 'threshold')).toBeCloseTo(-12, 5);
        expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues).toEqual(BASE);
    });

    it('restores saved controls after Amount modulation is disabled', () => {
        automationStore.set({ lanes: [] });
        configureModulation();
        modulationStore.set({
            modulators: [
                {
                    id: 'lfo-amount',
                    name: 'LFO',
                    trackId: TRACK_ID,
                    kind: 'lfo',
                    config: { kind: 'lfo', waveform: 'sine', rate: 4, sync: true, phase: 0, depth: 1 },
                    mappings: [
                        { targetTrackId: TRACK_ID, targetDeviceId: DEVICE_ID, targetParamId: 'amount', amount: 0.5 },
                    ],
                    enabled: true,
                },
            ],
        });
        const expected = render(baseline);
        expect(render(baseline)).toBeCloseTo(expected, 5);
        applyModulationToEngine(1, epoch);
        expect(writes.some(([name, value]) => name === 'amount' && value === 75)).toBe(true);
        expect(Math.abs(render(writes) - expected)).toBeGreaterThan(0.1);
        updateModulator('lfo-amount', { enabled: false });
        expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues).toEqual(BASE);
        expect(render(writes)).toBeCloseTo(expected, 5);
    });

    it('retains a separately modulated threshold when Amount modulation is disabled', () => {
        automationStore.set({ lanes: [] });
        configureModulation();
        modulationStore.set({
            modulators: [
                {
                    id: 'lfo-amount',
                    name: 'Amount',
                    trackId: TRACK_ID,
                    kind: 'lfo',
                    config: { kind: 'lfo', waveform: 'sine', rate: 4, sync: true, phase: 0, depth: 1 },
                    mappings: [
                        { targetTrackId: TRACK_ID, targetDeviceId: DEVICE_ID, targetParamId: 'amount', amount: 0.5 },
                    ],
                    enabled: true,
                },
                {
                    id: 'lfo-threshold',
                    name: 'Threshold',
                    trackId: TRACK_ID,
                    kind: 'lfo',
                    config: { kind: 'lfo', waveform: 'sine', rate: 4, sync: true, phase: 0, depth: 1 },
                    mappings: [
                        {
                            targetTrackId: TRACK_ID,
                            targetDeviceId: DEVICE_ID,
                            targetParamId: 'threshold',
                            amount: 8 / 60,
                        },
                    ],
                    enabled: true,
                },
            ],
        });
        applyModulationToEngine(1, epoch);
        expect(writes.some(([name, value]) => name === 'threshold' && value === -12)).toBe(true);
        const before: [string, number][] = [...baseline, ['amount', 75], ['threshold', -12]];
        expect(render(writes)).toBeCloseTo(render(before), 5);
        updateModulator('lfo-amount', { enabled: false });
        const expected: [string, number][] = [...baseline, ['threshold', -12]];
        expect(render(writes)).toBeCloseTo(render(expected), 5);
        const countAfterRelease = writes.length;
        applyModulationToEngine(1, epoch);
        expect(writes.slice(countAfterRelease).some(([name]) => name === 'threshold')).toBe(false);
        expect(render(writes)).toBeCloseTo(render(expected), 5);
    });
    it('ignores an automation lane removed before the next tick when modulation releases', () => {
        configureModulation();
        const thresholdLane = lane('threshold', -12, -60, 0);
        automationStore.set({ lanes: [thresholdLane] });
        applyAutomation(0);
        expect(readOwnedAppliedAutomationValue(TRACK_ID, DEVICE_ID, 'threshold')).toBe(-12);
        modulationStore.set({
            modulators: [
                {
                    id: 'lfo-amount',
                    name: 'Amount',
                    trackId: TRACK_ID,
                    kind: 'lfo',
                    config: { kind: 'lfo', waveform: 'sine', rate: 4, sync: true, phase: 0, depth: 1 },
                    mappings: [
                        { targetTrackId: TRACK_ID, targetDeviceId: DEVICE_ID, targetParamId: 'amount', amount: 0.5 },
                    ],
                    enabled: true,
                },
            ],
        });
        applyModulationToEngine(1, epoch);
        automationStore.set({ lanes: [] });
        expect(readOwnedAppliedAutomationValue(TRACK_ID, DEVICE_ID, 'threshold')).toBeUndefined();
        updateModulator('lfo-amount', { enabled: false });
        expect(render(writes)).toBeCloseTo(render(baseline), 5);
    });

    it('retires the delivered automation owner on real scheduler stop', () => {
        automationStore.set({ lanes: [lane('threshold', -12, -60, 0)] });
        applyAutomation(0);
        expect(readOwnedAppliedAutomationValue(TRACK_ID, DEVICE_ID, 'threshold')).toBe(-12);
        stopPlayheadScheduler();
        expect(readOwnedAppliedAutomationValue(TRACK_ID, DEVICE_ID, 'threshold')).toBeUndefined();
    });

    it('expires a follower receipt when its source disappears', () => {
        const source = { ...lane('source', -12, -60, 0), enabled: false };
        const follower = { ...lane('threshold', 0, -60, 0), points: [], linkedLaneId: source.id };
        automationStore.set({ lanes: [source, follower] });
        applyAutomation(1);
        expect(readOwnedAppliedAutomationValue(TRACK_ID, DEVICE_ID, 'threshold')).toBe(-12);
        automationStore.set({ lanes: [source, follower] });
        expect(readOwnedAppliedAutomationValue(TRACK_ID, DEVICE_ID, 'threshold')).toBe(-12);
        automationStore.set({ lanes: [{ ...source, points: [] }, follower] });
        expect(readOwnedAppliedAutomationValue(TRACK_ID, DEVICE_ID, 'threshold')).toBeUndefined();
        automationStore.set({ lanes: [follower] });
        expect(readOwnedAppliedAutomationValue(TRACK_ID, DEVICE_ID, 'threshold')).toBeUndefined();
    });

    it('expires a follower receipt when an intermediate link changes source or scale', () => {
        const source = { ...lane('source', -12, -60, 0), enabled: false };
        const other = { ...lane('other', -28, -60, 0), enabled: false };
        const middle = { ...lane('middle', 0, -60, 0), enabled: false, linkedLaneId: source.id };
        const follower = { ...lane('threshold', 0, -60, 0), points: [], linkedLaneId: middle.id };
        automationStore.set({ lanes: [source, other, middle, follower] });
        applyAutomation(1);
        expect(readOwnedAppliedAutomationValue(TRACK_ID, DEVICE_ID, 'threshold')).toBe(-12);
        automationStore.set({ lanes: [source, other, { ...middle, linkedLaneId: other.id }, follower] });
        expect(readOwnedAppliedAutomationValue(TRACK_ID, DEVICE_ID, 'threshold')).toBeUndefined();
        automationStore.set({ lanes: [source, other, { ...middle, linkScale: 0.5 }, follower] });
        expect(readOwnedAppliedAutomationValue(TRACK_ID, DEVICE_ID, 'threshold')).toBeUndefined();
    });

    it('retains automated Threshold when one released modulator mapped both controls', () => {
        configureModulation();
        automationStore.set({ lanes: [lane('threshold', -12, -60, 0)] });
        applyAutomation(0);
        modulationStore.set({
            modulators: [
                {
                    id: 'lfo-amount',
                    name: 'Amount',
                    trackId: TRACK_ID,
                    kind: 'lfo',
                    config: { kind: 'lfo', waveform: 'sine', rate: 4, sync: true, phase: 0, depth: 1 },
                    mappings: [
                        { targetTrackId: TRACK_ID, targetDeviceId: DEVICE_ID, targetParamId: 'amount', amount: 0.5 },
                        { targetTrackId: TRACK_ID, targetDeviceId: DEVICE_ID, targetParamId: 'threshold', amount: 0 },
                    ],
                    enabled: true,
                },
            ],
        });
        applyModulationToEngine(1, epoch);
        updateModulator('lfo-amount', { enabled: false });
        const expected: [string, number][] = [...baseline, ['threshold', -12]];
        expect(render(writes)).toBeCloseTo(render(expected), 5);
    });
    function setAmountModulator(): void {
        modulationStore.set({
            modulators: [
                {
                    id: 'lfo-amount',
                    name: 'Amount',
                    trackId: TRACK_ID,
                    kind: 'lfo',
                    config: { kind: 'lfo', waveform: 'sine', rate: 4, sync: true, phase: 0, depth: 1 },
                    mappings: [
                        { targetTrackId: TRACK_ID, targetDeviceId: DEVICE_ID, targetParamId: 'amount', amount: 0.5 },
                    ],
                    enabled: true,
                },
            ],
        });
    }

    it('hands a released duplicate Threshold driver back to the surviving flat lane', () => {
        configureModulation();
        const earlier = {
            ...lane('threshold', -12, -60, 0),
            points: [
                { id: 'earlier-start', beat: 0, value: -12, curve: 'step' as const, tension: 0 },
                { id: 'earlier-end', beat: 4, value: -12, curve: 'step' as const, tension: 0 },
            ],
        };
        const later = {
            ...lane('threshold', -28, -60, 0),
            id: 'lane-legacy-threshold',
            parameterId: 'gluten:threshold',
            points: [
                { id: 'later-start', beat: 0, value: -28, curve: 'step' as const, tension: 0 },
                { id: 'later-end', beat: 4, value: -28, curve: 'step' as const, tension: 0 },
            ],
        };
        automationStore.set({ lanes: [earlier, later] });
        applyAutomation(1);
        setAmountModulator();
        applyModulationToEngine(1, epoch, appliedAutomationBases);
        automationStore.set({ lanes: [earlier, { ...later, enabled: false }] });
        updateModulator('lfo-amount', { enabled: false });
        expect(writes.findLast(([name]) => name === 'threshold')?.[1]).toBe(-12);
        applyAutomation(1);
        applyAutomation(1);
        expect(writes.findLast(([name]) => name === 'threshold')?.[1]).toBe(-12);
        expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues).toEqual(BASE);
    });

    it('hands a removed duplicate driver back without an Amount release', () => {
        const earlier = lane('threshold', -12, -60, 0);
        const later = { ...lane('threshold', -28, -60, 0), id: 'legacy', parameterId: 'gluten:threshold' };
        automationStore.set({ lanes: [earlier, later] });
        applyAutomation(1);
        automationStore.set({ lanes: [earlier] });
        applyAutomation(1);
        expect(writes.findLast(([name]) => name === 'threshold')?.[1]).toBe(-12);
        applyAutomation(1);
        expect(writes.findLast(([name]) => name === 'threshold')?.[1]).toBe(-12);
    });

    it('reasserts the material lane when a duplicate becomes zero-span on a tick', () => {
        const earlier = {
            ...lane('threshold', -12, -60, 0),
            points: [
                { id: 'a', beat: 0, value: -12, curve: 'step' as const, tension: 0 },
                { id: 'b', beat: 36, value: -12, curve: 'step' as const, tension: 0 },
            ],
        };
        const later = {
            ...earlier,
            id: 'legacy',
            parameterId: 'gluten:threshold',
            points: [
                { id: 'c', beat: 0, value: -28, curve: 'step' as const, tension: 0 },
                { id: 'd', beat: 36, value: -28, curve: 'step' as const, tension: 0 },
            ],
        };
        automationStore.set({ lanes: [earlier, later] });
        applyAutomation(1);
        automationStore.set({ lanes: [earlier, { ...later, points: [later.points[0]!] }] });
        applyAutomation(1);
        applyAutomation(1);
        expect(writes.findLast(([name]) => name === 'threshold')?.[1]).toBe(-12);
    });

    it('hands a duplicate reduced to one point back to the material lane', () => {
        configureModulation();
        const earlier = {
            ...lane('threshold', -12, -60, 0),
            points: [
                { id: 'a', beat: 0, value: -12, curve: 'step' as const, tension: 0 },
                { id: 'b', beat: 36, value: -12, curve: 'step' as const, tension: 0 },
            ],
        };
        const later = {
            ...lane('threshold', -28, -60, 0),
            id: 'legacy',
            parameterId: 'gluten:threshold',
            points: [
                { id: 'c', beat: 0, value: -28, curve: 'step' as const, tension: 0 },
                { id: 'd', beat: 36, value: -28, curve: 'step' as const, tension: 0 },
            ],
        };
        automationStore.set({ lanes: [earlier, later] });
        applyAutomation(1);
        setAmountModulator();
        applyModulationToEngine(1, epoch, appliedAutomationBases);
        automationStore.set({ lanes: [earlier, { ...later, points: [later.points[0]!] }] });
        updateModulator('lfo-amount', { enabled: false });
        expect(writes.findLast(([name]) => name === 'threshold')?.[1]).toBe(-12);
        applyAutomation(1);
        applyAutomation(1);
        expect(writes.findLast(([name]) => name === 'threshold')?.[1]).toBe(-12);
    });

    it('returns Amount to the still-driving flat automation after modulation releases', () => {
        configureModulation();
        automationStore.set({ lanes: [lane('amount', 40, 0, 100)] });
        applyAutomation(1);
        setAmountModulator();
        applyModulationToEngine(1, epoch, appliedAutomationBases);
        expect(writes.some(([name, value]) => name === 'amount' && value === 90)).toBe(true);
        updateModulator('lfo-amount', { enabled: false });
        const afterRelease = render(writes);
        const count = writes.length;
        applyAutomation(1);
        expect(writes.slice(count).some(([name]) => name === 'amount')).toBe(false);
        expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues).toEqual(BASE);
        const expected: [string, number][] = [...baseline, ['amount', 40]];
        expect(afterRelease).toBeCloseTo(render(expected), 5);
        expect(render(writes)).toBeCloseTo(render(expected), 5);
    });

    it('does not restore a clip automation value after its clip moves outside the read beat', () => {
        configureModulation();
        const clip = {
            id: 'clip',
            trackId: TRACK_ID,
            name: 'Clip',
            type: 'audio' as const,
            startBeat: 0,
            endBeat: 4,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#000000',
            locked: false,
            muted: false,
        };
        setTrackStoreState({ ...defaultTrackState, tracks: [{ ...track(), clips: [clip] }] });
        automationStore.set({ lanes: [{ ...lane('threshold', -12, -60, 0), clipId: clip.id }] });
        applyAutomation(1);
        expect(readOwnedAppliedAutomationValue(TRACK_ID, DEVICE_ID, 'threshold')).toBe(-12);
        setAmountModulator();
        applyModulationToEngine(1, epoch, appliedAutomationBases);
        setTrackStoreState({
            ...defaultTrackState,
            tracks: [{ ...track(), clips: [{ ...clip, startBeat: 8, endBeat: 12 }] }],
        });
        updateModulator('lfo-amount', { enabled: false });
        expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues).toEqual(BASE);
        expect(render(writes)).toBeCloseTo(render(baseline), 5);
    });
    it('retains independently automated Threshold when Amount modulation releases to automation', () => {
        configureModulation();
        automationStore.set({ lanes: [lane('amount', 40, 0, 100), lane('threshold', -12, -60, 0)] });
        applyAutomation(1);
        setAmountModulator();
        applyModulationToEngine(1, epoch, appliedAutomationBases);
        const before = writes.length;
        updateModulator('lfo-amount', { enabled: false });
        expect(writes.slice(before)).toEqual([
            ['amount', 40],
            ['threshold', -12],
            ['ratio', 4.4],
        ]);
        expect(trackStore.value?.tracks[0]?.devices[0]?.parameterValues).toEqual(BASE);
        const expected: [string, number][] = [...baseline, ['amount', 40], ['threshold', -12]];
        expect(render(writes)).toBeCloseTo(render(expected), 5);
    });
});
