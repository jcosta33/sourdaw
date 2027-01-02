import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createCrustRuntimeParameterIds } from '../../models/CrustRuntimeControl';
import { createGlutenRuntimeParameterIds } from '../../models/GlutenRuntimeControl';
import { GRINDER_LIVE_PARAMETER_IDS } from '../../models/GrinderRuntimeControl';
import { createTransientShaperControl } from '../../models/TransientShaperControl';
import { installWorkletGlobals, makeChannels } from '../../testing/wasmViewGrowthHarness';

import { loadWorkletProcessor } from './workletBundleHarness';

const SAMPLE_RATE = 48_000;
const QUANTUM = 128;

const dawDspWasm = new WebAssembly.Module(readFileSync(resolve(process.cwd(), 'public/wasm/daw-dsp/daw_dsp_bg.wasm')));
const proofChamberWasm = new WebAssembly.Module(
    readFileSync(resolve(process.cwd(), 'public/wasm/proof-chamber/proof_chamber_bg.wasm'))
);
const scoringWasm = new WebAssembly.Module(readFileSync(resolve(process.cwd(), 'public/wasm/scoring/scoring_bg.wasm')));

type RestingProcessorBase = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> };
    isResting: boolean;
    restedBlocks: number;
};

type TwoArgProcessor = RestingProcessorBase & {
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
};

type ThreeArgProcessor = RestingProcessorBase & {
    process(inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean;
};

function send(proc: RestingProcessorBase, data: unknown): void {
    proc.port.onmessage?.({ data });
}

function stereoImpulse(frames: number, offset: number, amplitude: number): Float32Array[] {
    const ch0 = new Float32Array(frames);
    const ch1 = new Float32Array(frames);
    ch0[offset] = amplitude;
    ch1[offset] = amplitude;
    return [ch0, ch1];
}

function expectZeroChannels(channels: Float32Array[]): void {
    for (const ch of channels) {
        expect(ch.every((s) => s === 0)).toBe(true);
    }
}

function installSampleRateWorkletGlobals<TProcessor>() {
    const globals = installWorkletGlobals<TProcessor>();
    vi.stubGlobal('sampleRate', SAMPLE_RATE);
    return globals;
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
});

describe('workletBundleHarness bundling with effectRestGate', () => {
    it('bundles resting processors into a single self-contained worklet asset', async () => {
        const BitcrusherCtor = await loadWorkletProcessor<ThreeArgProcessor>({
            entryFileName: 'bitcrusherRateProcessor.ts',
            registeredName: 'bitcrusher-rate-processor',
        });
        const TransientCtor = await loadWorkletProcessor<ThreeArgProcessor>({
            entryFileName: 'transientShaperProcessor.ts',
            registeredName: 'transient-shaper-processor',
        });
        expect(typeof BitcrusherCtor).toBe('function');
        expect(typeof TransientCtor).toBe('function');
    });
});

describe('BitcrusherRateProcessor silence resting & phase parity', () => {
    it('finishes held sample, rests on zero input, wakes mid-quantum with exact phase, and wakes on NaN', async () => {
        const { registry } = installSampleRateWorkletGlobals<ThreeArgProcessor>();
        await import('../bitcrusherRateProcessor');
        const Ctor = registry.get('bitcrusher-rate-processor');
        if (!Ctor) {
            throw new Error('bitcrusher-rate-processor not registered');
        }

        const restedProc = new Ctor();
        const rateParam = new Float32Array([7.3]);
        const silent = makeChannels(2, QUANTUM);

        // Block 0: active tail on frames 120..127 (hit on grab at frame 125, held across block 0 -> 1!)
        const block0In = makeChannels(2, QUANTUM);
        block0In[0]!.fill(0.75, 120);
        block0In[1]!.fill(0.75, 120);
        const block0Out = makeChannels(2, QUANTUM);
        restedProc.process([block0In], [block0Out], { rate: rateParam });
        expect(restedProc.isResting).toBe(false);

        // Block 1: silent input, but held 0.75 drains until next grab in block 1 -> cannot rest yet
        const block1Out = makeChannels(2, QUANTUM);
        restedProc.process([silent], [block1Out], { rate: rateParam });
        expect(block1Out[0]![0]).toBeCloseTo(0.75, 6);
        expect(restedProc.isResting).toBe(false);

        // Run blocks 2..20 of silence -> rests and increments restedBlocks
        for (let b = 2; b < 20; b++) {
            const out = makeChannels(2, QUANTUM);
            restedProc.process([silent], [out], { rate: rateParam });
            expectZeroChannels(out);
        }
        expect(restedProc.isResting).toBe(true);
        expect(restedProc.restedBlocks).toBe(18);

        // Simulate exact sample-and-hold phase for f32 rate from frame 0 through block 20 frame 73 wake!
        const refRate = rateParam[0]!;
        const refHeld = [0, 0];
        let framesUntilGrab = 0;
        const stepRef = (l: number, r: number): [number, number] => {
            if (framesUntilGrab <= 0) {
                refHeld[0] = l;
                refHeld[1] = r;
                framesUntilGrab += refRate;
            }
            framesUntilGrab -= 1;
            return [refHeld[0]!, refHeld[1]!];
        };
        for (let f = 0; f < QUANTUM; f++) {
            stepRef(block0In[0]![f]!, block0In[1]![f]!);
        }
        for (let b = 1; b < 20; b++) {
            for (let f = 0; f < QUANTUM; f++) {
                stepRef(0, 0);
            }
        }

        // Block 20: mid-quantum wake impulse at frame 73 of 128
        const wakeIn = stereoImpulse(QUANTUM, 73, -0.42);
        const wakeOut = makeChannels(2, QUANTUM);
        restedProc.process([wakeIn], [wakeOut], { rate: rateParam });
        expect(restedProc.isResting).toBe(false);

        for (let f = 0; f < QUANTUM; f++) {
            const [expL, expR] = stepRef(wakeIn[0]![f]!, wakeIn[1]![f]!);
            expect(wakeOut[0]![f]).toBeCloseTo(expL, 6);
            expect(wakeOut[1]![f]).toBeCloseTo(expR, 6);
        }

        // Drain back into rest, then verify NaN wakes immediately
        for (let b = 0; b < 3; b++) {
            restedProc.process([silent], [makeChannels(2, QUANTUM)], { rate: rateParam });
        }
        expect(restedProc.isResting).toBe(true);
        const nanIn = makeChannels(2, QUANTUM);
        nanIn[0]![50] = Number.NaN;
        restedProc.process([nanIn], [makeChannels(2, QUANTUM)], { rate: rateParam });
        expect(restedProc.isResting).toBe(false);
    });
});

describe('TransientShaperProcessor resting & parity', () => {
    it('rests after 1.0s silence, skips WASM, wakes on frame 73/param, and keeps parity', async () => {
        const { registry } = installSampleRateWorkletGlobals<ThreeArgProcessor>();
        await import('../transientShaperProcessor');
        const Ctor = registry.get('transient-shaper-processor');
        if (!Ctor) {
            throw new Error('transient-shaper-processor not registered');
        }

        const ctrlA = createTransientShaperControl(0);
        const ctrlB = createTransientShaperControl(0);
        const proc = new Ctor({ processorOptions: { wasmModule: dawDspWasm, control: ctrlA.buffer } });
        const ref = new Ctor({ processorOptions: { wasmModule: dawDspWasm, control: ctrlB.buffer } });
        send(proc, { type: 'init' });
        send(ref, { type: 'init' });

        const inst = (proc as unknown as { instance: { process_left(i: number, a: number, s: number): number } })
            .instance;
        const leftSpy = vi.spyOn(inst, 'process_left');

        const refGate = (ref as unknown as { restGate: { wake(): void } }).restGate;
        const attack = new Float32Array([1.2]);
        const sustain = new Float32Array([0.8]);
        const epoch = new Float32Array([0]);
        const params = { attackGain: attack, sustainGain: sustain, _resetEpoch: epoch };

        // 1 block impulse + 400 blocks silence (> 375 blocks for 1.0s at 48kHz)
        const silent = makeChannels(2, QUANTUM);
        const runPair = (input: Float32Array[], customParams = params) => {
            const outProc = makeChannels(2, QUANTUM);
            const outRef = makeChannels(2, QUANTUM);
            refGate.wake();
            proc.process([input], [outProc], customParams);
            ref.process([input], [outRef], customParams);
            for (let ch = 0; ch < 2; ch++) {
                for (let f = 0; f < QUANTUM; f++) {
                    expect(Math.abs(outProc[ch]![f]! - outRef[ch]![f]!)).toBeLessThan(1e-6);
                }
            }
            return outProc;
        };

        runPair(stereoImpulse(QUANTUM, 10, 0.5));
        for (let b = 0; b < 390; b++) {
            runPair(silent);
        }
        expect(proc.isResting).toBe(true);
        expect(proc.restedBlocks).toBeGreaterThan(0);

        const callsBeforeRest = leftSpy.mock.calls.length;
        runPair(silent);
        expect(leftSpy.mock.calls.length).toBe(callsBeforeRest);

        // Param change wakes immediately
        runPair(silent, { attackGain: new Float32Array([1.5]), sustainGain: sustain, _resetEpoch: epoch });
        expect(proc.isResting).toBe(false);
        expect(leftSpy.mock.calls.length).toBe(callsBeforeRest + QUANTUM);

        // Re-rest and wake on mid-quantum impulse at frame 73
        for (let b = 0; b < 380; b++) {
            runPair(silent, { attackGain: new Float32Array([1.5]), sustainGain: sustain, _resetEpoch: epoch });
        }
        expect(proc.isResting).toBe(true);
        runPair(stereoImpulse(QUANTUM, 73, 0.4), {
            attackGain: new Float32Array([1.5]),
            sustainGain: sustain,
            _resetEpoch: epoch,
        });
        expect(proc.isResting).toBe(false);
    });
});

describe('ProofChamberProcessor tail preservation, self-generating guards, & parity', () => {
    it('finishes tail with mod_depth=0, keeps mod_depth>0 and algorithm=6 awake, and matches parity', async () => {
        const { registry } = installSampleRateWorkletGlobals<TwoArgProcessor>();
        await import('../proofChamberProcessor');
        const Ctor = registry.get('proof-chamber-processor');
        if (!Ctor) {
            throw new Error('proof-chamber-processor not registered');
        }

        // 1. mod_depth > 0 (default 0.3) stays awake across long silence
        const modProc = new Ctor({ processorOptions: { wasmModule: proofChamberWasm } });
        send(modProc, { type: 'init' });
        for (let b = 0; b < 260; b++) {
            modProc.process([makeChannels(2, QUANTUM)], [makeChannels(2, QUANTUM)]);
        }
        expect(modProc.isResting).toBe(false);
        expect(modProc.restedBlocks).toBe(0);

        // 2. algorithm = 6 (reverse) stays awake even when mod_depth = 0
        const revProc = new Ctor({ processorOptions: { wasmModule: proofChamberWasm } });
        send(revProc, { type: 'init' });
        send(revProc, { type: 'param', name: 'mod_depth', value: 0 });
        send(revProc, { type: 'param', name: 'algorithm', value: 6 });
        for (let b = 0; b < 260; b++) {
            revProc.process([makeChannels(2, QUANTUM)], [makeChannels(2, QUANTUM)]);
        }
        expect(revProc.isResting).toBe(false);
        expect(revProc.restedBlocks).toBe(0);

        // 3. mod_depth = 0, plate finishes tail before resting, skips WASM when resting, and keeps parity
        const proc = new Ctor({ processorOptions: { wasmModule: proofChamberWasm } });
        const ref = new Ctor({ processorOptions: { wasmModule: proofChamberWasm } });
        send(proc, { type: 'init' });
        send(ref, { type: 'init' });
        for (const target of [proc, ref]) {
            send(target, { type: 'param', name: 'mod_depth', value: 0 });
            send(target, { type: 'param', name: 'decay', value: 0.1 });
            send(target, { type: 'param', name: 'mix', value: 0.5 });
        }

        const inst = (proc as unknown as { _instance: { process(frames: number): number } })._instance;
        const wasmSpy = vi.spyOn(inst, 'process');
        const refGate = (ref as unknown as { _restGate: { wake(): void } })._restGate;
        const silent = makeChannels(2, QUANTUM);

        // Impulse at block 0 -> wet tail takes several blocks to decay below 1e-12
        const out0 = makeChannels(2, QUANTUM);
        const ref0 = makeChannels(2, QUANTUM);
        proc.process([stereoImpulse(QUANTUM, 8, 0.6)], [out0]);
        ref.process([stereoImpulse(QUANTUM, 8, 0.6)], [ref0]);

        // During early decay tail, must remain awake
        for (let b = 0; b < 30; b++) {
            const oP = makeChannels(2, QUANTUM);
            const oR = makeChannels(2, QUANTUM);
            refGate.wake();
            proc.process([silent], [oP]);
            ref.process([silent], [oR]);
        }
        expect(proc.isResting).toBe(false);

        // After enough silent blocks (tail decayed to -240 dBFS + 0.6s holdover = 225 blocks), enters rest
        for (let b = 0; b < 1200; b++) {
            const oP = makeChannels(2, QUANTUM);
            const oR = makeChannels(2, QUANTUM);
            refGate.wake();
            proc.process([silent], [oP]);
            ref.process([silent], [oR]);
            for (let f = 0; f < QUANTUM; f++) {
                expect(Math.abs(oP[0]![f]! - oR[0]![f]!)).toBeLessThan(1e-6);
            }
        }
        expect(proc.isResting).toBe(true);
        const callsAtRest = wasmSpy.mock.calls.length;
        const restedOut = makeChannels(2, QUANTUM);
        proc.process([silent], [restedOut]);
        expect(wasmSpy.mock.calls.length).toBe(callsAtRest);
        expectZeroChannels(restedOut);

        // Mid-quantum wake at frame 73 matches active reference
        const wakeIn = stereoImpulse(QUANTUM, 73, 0.5);
        const wakeOut = makeChannels(2, QUANTUM);
        const wakeRef = makeChannels(2, QUANTUM);
        refGate.wake();
        proc.process([wakeIn], [wakeOut]);
        ref.process([wakeIn], [wakeRef]);
        expect(proc.isResting).toBe(false);
        expect(wasmSpy.mock.calls.length).toBe(callsAtRest + 1);
        for (let f = 0; f < QUANTUM; f++) {
            expect(Math.abs(wakeOut[0]![f]! - wakeRef[0]![f]!)).toBeLessThan(1e-6);
        }

        // Re-rest and wake on NaN sample
        for (let b = 0; b < 1200; b++) {
            proc.process([silent], [makeChannels(2, QUANTUM)]);
        }
        expect(proc.isResting).toBe(true);
        const nanIn = makeChannels(2, QUANTUM);
        nanIn[1]![19] = Number.NaN;
        proc.process([nanIn], [makeChannels(2, QUANTUM)]);
        expect(proc.isResting).toBe(false);
    });
});

describe('Crust, Gluten, Proof, Knead, Grinder, and Scoring resting', () => {
    it('CrustProcessor enters rest, skips WASM, publishes silent live SAB meters, and wakes on control', async () => {
        const { registry } = installSampleRateWorkletGlobals<TwoArgProcessor>();
        await import('../crustProcessor');
        const Ctor = registry.get('crust-processor');
        if (!Ctor) {
            throw new Error('crust-processor not registered');
        }

        const proc = new Ctor({ processorOptions: { wasmModule: dawDspWasm } });
        send(proc, { type: 'init' });
        const sab = new SharedArrayBuffer(128);
        const sabView = new Float32Array(sab, 0, 32);
        send(proc, { type: 'init-sab', sab, byteOffset: 0 });
        send(proc, {
            schemaVersion: 1,
            command: 'initialize-fallback-control',
            target: {
                trackId: 't1',
                deviceId: 'c1',
                deviceType: 'crust',
                parameterIds: createCrustRuntimeParameterIds(),
            },
            correlation: { workletGeneration: 1 },
        });
        send(proc, {
            schemaVersion: 1,
            command: 'set-fallback-param',
            target: { trackId: 't1', deviceId: 'c1', deviceType: 'crust', parameterId: 'algorithm' },
            value: 7,
            correlation: { workletGeneration: 1, controlSequence: 1 },
            scheduling: { targetFrame: null, deadlineFrame: null },
        });
        send(proc, {
            schemaVersion: 1,
            command: 'set-fallback-param',
            target: { trackId: 't1', deviceId: 'c1', deviceType: 'crust', parameterId: 'lookahead' },
            value: 0,
            correlation: { workletGeneration: 1, controlSequence: 2 },
            scheduling: { targetFrame: null, deadlineFrame: null },
        });

        const inst = (proc as unknown as { _instance: { process(frames: number): number } })._instance;
        const spy = vi.spyOn(inst, 'process');
        const silent = makeChannels(2, QUANTUM);

        // Wall (12ms) + 0 lookahead = 0.366s = 138 blocks; start with active signal so meters populate
        for (let b = 0; b < 8; b++) {
            proc.process([stereoImpulse(QUANTUM, 0, 0.5)], [makeChannels(2, QUANTUM)]);
        }
        for (let b = 0; b < 145; b++) {
            proc.process([silent], [makeChannels(2, QUANTUM)]);
        }
        expect(proc.isResting).toBe(true);
        const callsAtRest = spy.mock.calls.length;
        const restedBefore = proc.restedBlocks;
        proc.process([silent], [makeChannels(2, QUANTUM)]);
        expect(spy.mock.calls.length).toBe(callsAtRest);
        expect(proc.restedBlocks).toBe(restedBefore + 1);
        expect(proc.restedBlocks).toBeGreaterThan(0);
        expect(sabView[0]).toBe(0);
        expect(sabView[1]).toBe(-100);
        expect(sabView[2]).toBe(-100);
        expect(sabView[4]).toBe(-100);
        expect(sabView[5]).toBe(-100);
        expect(Number.isFinite(sabView[3])).toBe(true);
        expect(Number.isFinite(sabView[6])).toBe(true);
        expect(Number.isFinite(sabView[7])).toBe(true);
        expect(Number.isFinite(sabView[8])).toBe(true);
        expect(Number.isFinite(sabView[9])).toBe(true);

        // Fallback control wakes
        send(proc, {
            schemaVersion: 1,
            command: 'set-fallback-param',
            target: { trackId: 't1', deviceId: 'c1', deviceType: 'crust', parameterId: 'gain' },
            value: 1,
            correlation: { workletGeneration: 1, controlSequence: 3 },
            scheduling: { targetFrame: null, deadlineFrame: null },
        });
        expect(proc.isResting).toBe(false);

        // Dithered Crust produces noise floor > 1e-12 and must stay awake across holdover
        send(proc, {
            schemaVersion: 1,
            command: 'set-fallback-param',
            target: { trackId: 't1', deviceId: 'c1', deviceType: 'crust', parameterId: 'dither' },
            value: 1,
            correlation: { workletGeneration: 1, controlSequence: 4 },
            scheduling: { targetFrame: null, deadlineFrame: null },
        });
        const restedBeforeDither = proc.restedBlocks;
        for (let b = 0; b < 160; b++) {
            proc.process([silent], [makeChannels(2, QUANTUM)]);
        }
        expect(proc.isResting).toBe(false);
        expect(proc.restedBlocks).toBe(restedBeforeDither);
    });

    it('GlutenProcessor finishes holdover, publishes silent meters, and wakes on sidechain inputs[1]', async () => {
        const { registry } = installSampleRateWorkletGlobals<TwoArgProcessor>();
        await import('../glutenProcessor');
        const Ctor = registry.get('gluten-processor');
        if (!Ctor) {
            throw new Error('gluten-processor not registered');
        }

        const proc = new Ctor({ processorOptions: { wasmModule: dawDspWasm } });
        send(proc, { type: 'init' });
        const sab = new SharedArrayBuffer(128);
        const sabView = new Float32Array(sab, 0, 32);
        send(proc, { type: 'init-sab', sab, byteOffset: 0 });
        send(proc, {
            schemaVersion: 1,
            command: 'initialize-fallback-control',
            target: {
                trackId: 't1',
                deviceId: 'g1',
                deviceType: 'gluten',
                parameterIds: createGlutenRuntimeParameterIds(),
            },
            correlation: { workletGeneration: 1 },
        });
        send(proc, {
            schemaVersion: 1,
            command: 'set-fallback-param',
            target: { trackId: 't1', deviceId: 'g1', deviceType: 'gluten', parameterId: 'autoRelease' },
            value: 0,
            correlation: { workletGeneration: 1, controlSequence: 1 },
            scheduling: { targetFrame: null, deadlineFrame: null },
        });
        send(proc, {
            schemaVersion: 1,
            command: 'set-fallback-param',
            target: { trackId: 't1', deviceId: 'g1', deviceType: 'gluten', parameterId: 'release' },
            value: 25,
            correlation: { workletGeneration: 1, controlSequence: 2 },
            scheduling: { targetFrame: null, deadlineFrame: null },
        });

        const inst = (proc as unknown as { _instance: { process(frames: number): number } })._instance;
        const spy = vi.spyOn(inst, 'process');
        const silent = makeChannels(2, QUANTUM);

        // First feed active signal so _owesSilentReading is true, then silence for 1.0s (375 blocks)
        proc.process([stereoImpulse(QUANTUM, 0, 0.5)], [makeChannels(2, QUANTUM)]);
        for (let b = 0; b < 385; b++) {
            proc.process([silent], [makeChannels(2, QUANTUM)]);
        }
        expect(proc.isResting).toBe(true);
        expect(sabView[1]).toBe(-100);
        expect(sabView[2]).toBe(-100);

        const callsAtRest = spy.mock.calls.length;
        proc.process([silent], [makeChannels(2, QUANTUM)]);
        expect(spy.mock.calls.length).toBe(callsAtRest);

        // External sidechain (inputs[1]) wakes GlutenProcessor even when inputs[0] is silent
        proc.process([silent, stereoImpulse(QUANTUM, 32, 0.5)], [makeChannels(2, QUANTUM)]);
        expect(proc.isResting).toBe(false);
        expect(spy.mock.calls.length).toBe(callsAtRest + 1);
    });

    it('ProofProcessor enters rest, clears live SAB meters while preserving cumulative slots, and wakes', async () => {
        const { registry } = installSampleRateWorkletGlobals<TwoArgProcessor>();
        await import('../proofProcessor');
        const Ctor = registry.get('proof-processor');
        if (!Ctor) {
            throw new Error('proof-processor not registered');
        }

        const proc = new Ctor({ processorOptions: { wasmModule: dawDspWasm } });
        send(proc, { type: 'init' });
        const sab = new SharedArrayBuffer(128);
        const sabView = new Float32Array(sab, 0, 32);
        send(proc, { type: 'init-sab', sab, byteOffset: 0 });
        for (const name of [
            'lim_release',
            'dyn_band0_release',
            'dyn_band1_release',
            'dyn_band2_release',
            'dyn_band3_release',
            'dyneq_band0_release',
            'dyneq_band1_release',
            'dyneq_band2_release',
            'dyneq_band3_release',
        ]) {
            send(proc, { type: 'param', name, value: 10 });
        }

        const inst = (proc as unknown as { _instance: { process(frames: number): number } })._instance;
        const spy = vi.spyOn(inst, 'process');
        const silent = makeChannels(2, QUANTUM);

        // Feed active blocks so meters populate before resting
        for (let b = 0; b < 8; b++) {
            proc.process([stereoImpulse(QUANTUM, 0, 0.5)], [makeChannels(2, QUANTUM)]);
        }

        // Tail decay to -240 dBFS + 10ms * 18 + 0.25s (~162 blocks + latency)
        for (let b = 0; b < 500; b++) {
            proc.process([silent], [makeChannels(2, QUANTUM)]);
        }
        expect(proc.isResting).toBe(true);
        const callsAtRest = spy.mock.calls.length;
        proc.process([silent], [makeChannels(2, QUANTUM)]);
        expect(spy.mock.calls.length).toBe(callsAtRest);

        expect(sabView[0]).toBe(-100);
        expect(sabView[1]).toBe(-100);
        expect(sabView[2]).toBe(-100);
        expect(sabView[6]).toBe(1);
        for (let idx = 7; idx < 24; idx++) {
            expect(sabView[idx]).toBe(0);
        }
        expect(Number.isFinite(sabView[3])).toBe(true);
        expect(Number.isFinite(sabView[4])).toBe(true);
        expect(Number.isFinite(sabView[5])).toBe(true);
        expect(Number.isFinite(sabView[24])).toBe(true);

        send(proc, { type: 'param', name: 'output_gain', value: 0 });
        expect(proc.isResting).toBe(false);

        // Dithered Proof produces noise floor > 1e-12 and stays awake across holdover
        send(proc, { type: 'param', name: 'dither_mode', value: 1 });
        send(proc, { type: 'param', name: 'dither_bits', value: 16 });
        const restedBeforeDither = proc.restedBlocks;
        for (let b = 0; b < 180; b++) {
            proc.process([silent], [makeChannels(2, QUANTUM)]);
        }
        expect(proc.isResting).toBe(false);
        expect(proc.restedBlocks).toBe(restedBeforeDither);
    });

    it('KneadProcessor drains 2048-sample ring when bypassed and rests after holdover', async () => {
        const { registry } = installSampleRateWorkletGlobals<TwoArgProcessor>();
        await import('../kneadProcessor');
        const Ctor = registry.get('knead-processor');
        if (!Ctor) {
            throw new Error('knead-processor not registered');
        }

        const proc = new Ctor({ processorOptions: { wasmModule: dawDspWasm } });
        send(proc, { type: 'init' });
        const inst = (proc as unknown as { _instance: { process(frames: number): number } })._instance;
        const spy = vi.spyOn(inst, 'process');

        // Feed impulse then bypass and wait for ring + 0.25s holdover (~110 blocks)
        proc.process([stereoImpulse(QUANTUM, 0, 0.5)], [makeChannels(2, QUANTUM)]);
        send(proc, { type: 'bypass', bypassed: true });

        const silent = makeChannels(2, QUANTUM);
        proc.process([silent], [makeChannels(2, QUANTUM)]);
        expect(proc.isResting).toBe(false);

        for (let b = 0; b < 130; b++) {
            proc.process([silent], [makeChannels(2, QUANTUM)]);
        }
        expect(proc.isResting).toBe(true);
        const callsAtRest = spy.mock.calls.length;
        proc.process([silent], [makeChannels(2, QUANTUM)]);
        expect(spy.mock.calls.length).toBe(callsAtRest);

        send(proc, { type: 'bypass', bypassed: false });
        expect(proc.isResting).toBe(false);
    });

    it('KneadProcessor stays awake while retune glide unwinds onto silence before resting', async () => {
        const { registry } = installSampleRateWorkletGlobals<TwoArgProcessor>();
        await import('../kneadProcessor');
        const Ctor = registry.get('knead-processor');
        if (!Ctor) {
            throw new Error('knead-processor not registered');
        }

        const transportSAB = new SharedArrayBuffer(128);
        const tView = new Float64Array(transportSAB);
        const tSeq = new Int32Array(transportSAB);
        tView[0] = 1;
        tView[5] = 1;
        tView[8] = 0.5;
        tSeq[14] = 2;

        const proc = new Ctor({ processorOptions: { wasmModule: dawDspWasm } });
        send(proc, { type: 'init', transportSAB });
        send(proc, {
            type: 'update-state',
            clips: {
                clip1: {
                    startBeat: 0,
                    endBeat: 4,
                    startSeconds: 0,
                    retuneSpeedMs: 400,
                    blobs: [
                        {
                            startTime: 0,
                            endTime: 1.0,
                            pitchCenterCents: 200,
                            originalPitchCenterCents: 0,
                        },
                    ],
                },
            },
        });

        const inst = (proc as unknown as { _instance: { process(frames: number): number } })._instance;
        const spy = vi.spyOn(inst, 'process');
        const silent = makeChannels(2, QUANTUM);

        // Process 32 blocks (4096 samples = 2 analysis frames) inside shifted blob -> appliedShift > 0
        for (let b = 0; b < 32; b++) {
            proc.process([silent], [makeChannels(2, QUANTUM)]);
        }
        const glideProc = proc as TwoArgProcessor & { appliedShift: number };
        expect(glideProc.appliedShift).toBeGreaterThan(0.2);

        // Exit blob onto targetShift = 0 with silent input: holdover alone is ~110 blocks,
        // but 400ms retune glide takes ~3.0s (~1125 blocks) to unwind below 0.001 st.
        tView[8] = 2.0;
        tSeq[14] = 4;
        for (let b = 0; b < 300; b++) {
            proc.process([silent], [makeChannels(2, QUANTUM)]);
        }
        expect(glideProc.appliedShift).toBeGreaterThan(0.01);
        expect(proc.isResting).toBe(false);
        expect(proc.restedBlocks).toBe(0);

        // Run until glide settles + 110-block holdover finishes -> enters rest and skips WASM
        for (let b = 0; b < 1100; b++) {
            proc.process([silent], [makeChannels(2, QUANTUM)]);
        }
        expect(glideProc.appliedShift).toBe(0);
        expect(proc.isResting).toBe(true);
        const callsAtRest = spy.mock.calls.length;
        proc.process([silent], [makeChannels(2, QUANTUM)]);
        expect(spy.mock.calls.length).toBe(callsAtRest);
    });

    it('GrinderProcessor rests with silent live SAB meters and stays AlwaysActive above 5000ms', async () => {
        const { registry } = installSampleRateWorkletGlobals<ThreeArgProcessor>();
        await import('../grinderProcessor');
        const Ctor = registry.get('grinder-processor');
        if (!Ctor) {
            throw new Error('grinder-processor not registered');
        }

        const proc = new Ctor({ processorOptions: { wasmModule: dawDspWasm } });
        send(proc, { type: 'init' });
        const sab = new SharedArrayBuffer(128);
        const sabView = new Float32Array(sab, 0, 32);
        send(proc, { type: 'init-sab', sab, byteOffset: 0 });
        send(proc, {
            schemaVersion: 1,
            command: 'initialize-fallback-control',
            target: {
                trackId: 't1',
                deviceId: 'gr1',
                deviceType: 'grinder',
                parameterIds: GRINDER_LIVE_PARAMETER_IDS,
                allowUncapturedImmediate: true,
            },
            correlation: { workletGeneration: 1 },
        });
        send(proc, {
            schemaVersion: 1,
            command: 'set-fallback-param',
            target: { trackId: 't1', deviceId: 'gr1', deviceType: 'grinder', parameterId: 'sagRecovery' },
            value: 1,
            correlation: { workletGeneration: 1, controlSequence: 1 },
            scheduling: { targetFrame: null, deadlineFrame: null },
        });

        const inst = (proc as unknown as { _instance: { process_automated(frames: number): boolean } })._instance;
        const spy = vi.spyOn(inst, 'process_automated');
        const silent = makeChannels(2, QUANTUM);

        // Feed active blocks so meters populate before resting
        for (let b = 0; b < 8; b++) {
            proc.process([stereoImpulse(QUANTUM, 0, 0.5)], [makeChannels(2, QUANTUM)], {});
        }

        // Cabinet IR + amp tail to -240 dBFS + 1.0s holdover (375 blocks)
        for (let b = 0; b < 800; b++) {
            proc.process([silent], [makeChannels(2, QUANTUM)], {});
        }
        expect(proc.isResting).toBe(true);
        const callsAtRest = spy.mock.calls.length;
        proc.process([silent], [makeChannels(2, QUANTUM)], {});
        expect(spy.mock.calls.length).toBe(callsAtRest);

        expect(sabView[0]).toBe(-100);
        expect(sabView[1]).toBe(-100);
        expect(sabView[2]).toBe(-100);
        expect(sabView[3]).toBe(-100);
        expect(sabView[4]).toBe(0);
        expect(sabView[5]).toBe(-100);
        expect(Number.isFinite(sabView[6])).toBe(true);
        expect(Number.isFinite(sabView[7])).toBe(true);
        expect(Number.isFinite(sabView[8])).toBe(true);
        expect(Number.isFinite(sabView[9])).toBe(true);

        // Setting sagRecovery = 2500ms (tau = 5250ms > 5000ms) wakes and forces AlwaysActive
        send(proc, {
            schemaVersion: 1,
            command: 'set-fallback-param',
            target: { trackId: 't1', deviceId: 'gr1', deviceType: 'grinder', parameterId: 'sagRecovery' },
            value: 2500,
            correlation: { workletGeneration: 1, controlSequence: 2 },
            scheduling: { targetFrame: null, deadlineFrame: null },
        });
        expect(proc.isResting).toBe(false);
        for (let b = 0; b < 400; b++) {
            proc.process([silent], [makeChannels(2, QUANTUM)], {});
        }
        expect(proc.isResting).toBe(false);
    });

    it('ScoringProcessor rests after 1.5s silence, clears telemetry, resets analysis, and skips WASM', async () => {
        const { registry } = installSampleRateWorkletGlobals<TwoArgProcessor>();
        await import('../scoringProcessor');
        const Ctor = registry.get('scoring-processor');
        if (!Ctor) {
            throw new Error('scoring-processor not registered');
        }

        const proc = new Ctor({ processorOptions: { wasmModule: scoringWasm } });
        send(proc, { type: 'init' });
        const sab = new SharedArrayBuffer(128);
        const sabView = new Float32Array(sab, 0, 32);
        send(proc, { type: 'init-sab', sab, byteOffset: 0 });

        const inst = (proc as unknown as { _instance: { process(frames: number): void; reset_analysis(): void } })
            ._instance;
        const processSpy = vi.spyOn(inst, 'process');
        const resetSpy = vi.spyOn(inst, 'reset_analysis');
        const silent = makeChannels(2, QUANTUM);

        // Feed active blocks so analysis and telemetry become active
        for (let b = 0; b < 8; b++) {
            proc.process([stereoImpulse(QUANTUM, 1, 0.5)], [makeChannels(2, QUANTUM)]);
        }

        // 1.5s holdover = 563 blocks
        for (let b = 0; b < 570; b++) {
            proc.process([silent], [makeChannels(2, QUANTUM)]);
        }
        expect(proc.isResting).toBe(true);
        expect(resetSpy).toHaveBeenCalled();
        expect(sabView[0]).toBe(0);

        const callsAtRest = processSpy.mock.calls.length;
        proc.process([silent], [makeChannels(2, QUANTUM)]);
        expect(processSpy.mock.calls.length).toBe(callsAtRest);

        send(proc, { type: 'param', name: 'poly', value: 1 });
        expect(proc.isResting).toBe(false);
    });
});
