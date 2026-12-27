import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { installWorkletGlobals, makeChannels } from '../../testing/wasmViewGrowthHarness';

import { descriptorChunkFixture } from './levainZoneDescriptorFixture';
import { stageAndCommitBank, WIDE_ZONE } from './levainZoneTableHarness';

type LevainProcessorLike = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> };
    process: (inputs: unknown[], outputs: unknown[]) => boolean;
    // The processor's engine, read to observe the shipped retired slot.
    _instance: { has_retired_bank: () => boolean; active_voices: () => number } | null;
};

const FRAMES = 128;
const SAMPLE_FRAMES = 4_800;
const wasmBytes = readFileSync(resolve(process.cwd(), 'public/wasm/daw-dsp/daw_dsp_bg.wasm'));
const wasmModule = new WebAssembly.Module(wasmBytes);

function send(processor: LevainProcessorLike, data: unknown): void {
    processor.port.onmessage?.({ data: descriptorChunkFixture(data) });
}

function posted(processor: LevainProcessorLike): { type?: string; loadToken?: number; done?: boolean }[] {
    return processor.port.postMessage.mock.calls.map(([message]) => message as { type?: string });
}

function stageBank(
    processor: LevainProcessorLike,
    loadToken: number,
    instrumentId: string,
    constant?: number,
    loopMode: 'forward' | 'none' = 'forward',
    recordedTransition = true
): void {
    send(processor, { type: 'beginSampleBank', bankKey: `bank-${loadToken}`, instrumentId, loadToken });
    const data = new Float32Array(SAMPLE_FRAMES).map((_, frame) => constant ?? Math.sin(frame * 0.05) * 0.5);
    send(processor, {
        type: 'beginSample',
        loadToken,
        sampleId: 0,
        frameCount: SAMPLE_FRAMES,
        channels: 1,
        sampleRate: 48_000,
    });
    send(processor, { type: 'sampleChunk', loadToken, sampleId: 0, floatOffset: 0, data });
    send(processor, { type: 'sealSample', loadToken, sampleId: 0 });
    send(processor, {
        type: 'addZone',
        loadToken,
        zoneId: 0,
        sampleId: 0,
        articulationId: 0,
        rootNote: 60,
        loKey: 0,
        hiKey: constant === undefined ? 127 : 66,
        loVel: 0,
        hiVel: 127,
        rrPos: 0,
        rrLen: 1,
        micId: 0,
        loopMode,
        loopStart: 0,
        loopEnd: SAMPLE_FRAMES,
        loopCrossfade: 0,
        gainDb: 0,
        attack: 0.005,
        decay: 0.1,
        sustain: 1,
        release: 0.3,
    });
    if (recordedTransition) {
        send(processor, {
            type: 'addLegatoTransition',
            loadToken,
            sampleId: 0,
            interval: 2,
            transitionType: 'slurred',
            dynamic: 'mf',
            crossfadeOutMs: 20,
        });
    }
}

function loadBank(
    processor: LevainProcessorLike,
    loadToken: number,
    instrumentId: string,
    loopMode: 'forward' | 'none' = 'forward',
    recordedTransition = true
): void {
    stageBank(processor, loadToken, instrumentId, undefined, loopMode, recordedTransition);
    stageAndCommitBank((data) => send(processor, data), wasmModule, loadToken, {
        zones: [WIDE_ZONE],
        numArticulations: 1,
        numMics: 1,
    });
}

function hasRetiredBank(processor: LevainProcessorLike): boolean {
    if (!processor._instance) {
        throw new TypeError('Expected an initialised engine');
    }
    return processor._instance.has_retired_bank();
}

async function renderFreshEnsembleAttack(
    note: number,
    ensembleTiming: boolean,
    instrumentId = 'marimba',
    attackSpreadMs?: number
): Promise<Float32Array[]> {
    vi.resetModules();
    const { registry } = installWorkletGlobals<LevainProcessorLike>();
    await import('../levainProcessor');
    const Processor = registry.get('levain-processor');
    if (!Processor) {
        throw new TypeError('Expected levain-processor registration');
    }
    const processor = new Processor({ processorOptions: { wasmModule } });
    send(processor, { type: 'init' });

    // The neutral default isolates sample timing; bowed callers include realism.
    loadBank(processor, 1, instrumentId);
    expect(posted(processor)).toContainEqual({ type: 'sampleBankLoaded', loadToken: 1 });
    send(processor, { type: 'param', name: 'humanize', value: 0 });
    send(processor, { type: 'param', name: 'legatoEnabled', value: 0 });
    send(processor, { type: 'param', name: 'ensembleTiming', value: ensembleTiming ? 1 : 0 });
    if (attackSpreadMs !== undefined) {
        send(processor, { type: 'param', name: 'attackSpread', value: attackSpreadMs });
    }
    send(processor, { type: 'noteOn', note, velocity: 100, sampleFrame: 0 });

    const quanta = 12;
    const rendered = makeChannels(2, quanta * FRAMES);
    const output = makeChannels(2, FRAMES);
    for (let quantum = 0; quantum < quanta; quantum++) {
        vi.stubGlobal('currentFrame', quantum * FRAMES);
        expect(processor.process([], [output])).toBe(true);
        rendered[0]!.set(output[0]!, quantum * FRAMES);
        rendered[1]!.set(output[1]!, quantum * FRAMES);
    }
    expect(posted(processor)).not.toContainEqual(expect.objectContaining({ type: 'error' }));
    expect(posted(processor)).not.toContainEqual(expect.objectContaining({ type: 'sampleBankError' }));
    for (const channel of rendered) {
        expect(channel.every(Number.isFinite)).toBe(true);
        expect(channel.some((sample) => Math.abs(sample) > 1e-6)).toBe(true);
    }
    return rendered;
}

async function renderStolenAttack(incomingPcm: number): Promise<Float32Array> {
    vi.resetModules();
    const { registry } = installWorkletGlobals<LevainProcessorLike>();
    await import('../levainProcessor');
    const Processor = registry.get('levain-processor');
    if (!Processor) {
        throw new TypeError('Expected levain-processor registration');
    }
    const processor = new Processor({ processorOptions: { wasmModule } });
    send(processor, { type: 'init' });
    stageBank(processor, 1, 'marimba', 0.25);
    send(processor, {
        type: 'beginSample',
        loadToken: 1,
        sampleId: 1,
        frameCount: SAMPLE_FRAMES,
        channels: 1,
        sampleRate: 48_000,
    });
    send(processor, {
        type: 'sampleChunk',
        loadToken: 1,
        sampleId: 1,
        floatOffset: 0,
        data: new Float32Array(SAMPLE_FRAMES).fill(incomingPcm),
    });
    send(processor, { type: 'sealSample', loadToken: 1, sampleId: 1 });
    send(processor, {
        type: 'addZone',
        loadToken: 1,
        zoneId: 1,
        sampleId: 1,
        articulationId: 0,
        rootNote: 67,
        loKey: 67,
        hiKey: 127,
        loVel: 0,
        hiVel: 127,
        rrPos: 0,
        rrLen: 1,
        micId: 0,
        loopMode: 'forward',
        loopStart: 0,
        loopEnd: SAMPLE_FRAMES,
        loopCrossfade: 0,
        gainDb: 0,
        attack: 0.005,
        decay: 0.1,
        sustain: 1,
        release: 0.3,
    });
    stageAndCommitBank((data) => send(processor, data), wasmModule, 1, {
        zones: [
            { ...WIDE_ZONE, hiKey: 66 },
            { ...WIDE_ZONE, zoneId: 1, loKey: 67 },
        ],
        numArticulations: 1,
        numMics: 1,
    });
    expect(posted(processor)).toContainEqual({ type: 'sampleBankLoaded', loadToken: 1 });
    send(processor, { type: 'param', name: 'humanize', value: 0 });
    send(processor, { type: 'param', name: 'legatoEnabled', value: 0 });
    send(processor, { type: 'param', name: 'ensembleTiming', value: 1 });
    for (let voice = 0; voice < 64; voice++) {
        send(processor, { type: 'noteOn', note: 60, velocity: 100, sampleFrame: 0 });
    }
    const output = makeChannels(2, FRAMES);
    for (let quantum = 0; quantum < 8; quantum++) {
        vi.stubGlobal('currentFrame', quantum * FRAMES);
        expect(processor.process([], [output])).toBe(true);
    }
    send(processor, { type: 'noteOn', note: 67, velocity: 100, sampleFrame: 8 * FRAMES });
    const rendered = new Float32Array(8 * FRAMES);
    for (let quantum = 0; quantum < 8; quantum++) {
        vi.stubGlobal('currentFrame', (8 + quantum) * FRAMES);
        expect(processor.process([], [output])).toBe(true);
        rendered.set(output[0]!, quantum * FRAMES);
    }
    expect(posted(processor)).not.toContainEqual(expect.objectContaining({ type: 'error' }));
    return rendered;
}

function onsetFrame(samples: Float32Array): number {
    const onset = samples.findIndex((sample) => Math.abs(sample) > 1e-6);
    if (onset < 0) {
        throw new TypeError('Expected a sounding sample attack');
    }
    return onset;
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
});

describe('shipped LevainProcessor bank retirement', () => {
    it('matches a queued humanized attack to its isolated destination', async () => {
        async function renderDestination(isolated: boolean): Promise<{ pcm: Float32Array[]; active: number }> {
            vi.resetModules();
            const { registry } = installWorkletGlobals<LevainProcessorLike>();
            await import('../levainProcessor');
            const Processor = registry.get('levain-processor');
            if (!Processor) {
                throw new TypeError('Expected levain-processor registration');
            }
            const processor = new Processor({ processorOptions: { wasmModule } });
            send(processor, { type: 'init' });
            loadBank(processor, 1, 'marimba');
            send(processor, { type: 'param', name: 'ensembleTiming', value: 0 });
            send(processor, { type: 'param', name: 'legatoEnabled', value: 1 });
            vi.stubGlobal('currentFrame', 0);
            if (isolated) {
                // Consume the first Humanizer draw before cancelling its note.
                send(processor, { type: 'noteOn', note: 60, velocity: 100 });
                send(processor, { type: 'allNotesOff' });
            } else {
                send(processor, { type: 'noteOn', note: 60, velocity: 100, sampleFrame: 0 });
            }
            send(processor, { type: 'noteOn', note: 64, velocity: 90, sampleFrame: 0 });

            const pcm = makeChannels(2, 96 * FRAMES);
            const output = makeChannels(2, FRAMES);
            for (let quantum = 0; quantum < 96; quantum++) {
                vi.stubGlobal('currentFrame', quantum * FRAMES);
                expect(processor.process([], [output])).toBe(true);
                for (let side = 0; side < 2; side++) {
                    pcm[side]!.set(output[side]!, quantum * FRAMES);
                }
            }
            if (!processor._instance) {
                throw new TypeError('Expected an initialised engine');
            }
            expect(posted(processor)).not.toContainEqual(expect.objectContaining({ type: 'error' }));
            return { pcm, active: processor._instance.active_voices() };
        }

        const queued = await renderDestination(false);
        const isolated = await renderDestination(true);
        expect(onsetFrame(isolated.pcm[0]!)).toBeGreaterThan(0);
        for (let side = 0; side < 2; side++) {
            const maximumDifference = queued.pcm[side]!.reduce(
                (maximum, sample, frame) => Math.max(maximum, Math.abs(sample - isolated.pcm[side]![frame]!)),
                0
            );
            expect(maximumDifference).toBe(0);
        }
        expect(queued.active).toBe(1);
        expect(isolated.active).toBe(1);
    });

    it('does not emit bowed realism for an unmatched note-off', async () => {
        const { registry } = installWorkletGlobals<LevainProcessorLike>();
        await import('../levainProcessor');
        const Processor = registry.get('levain-processor');
        if (!Processor) {
            throw new TypeError('Expected levain-processor registration');
        }
        const processor = new Processor({ processorOptions: { wasmModule } });
        send(processor, { type: 'init' });
        loadBank(processor, 1, 'violin-1');
        vi.stubGlobal('currentFrame', 0);
        send(processor, { type: 'noteOff', note: 60, channel: 2, sampleFrame: 0 });
        const output = makeChannels(2, FRAMES);
        for (let quantum = 0; quantum < 8; quantum++) {
            vi.stubGlobal('currentFrame', quantum * FRAMES);
            expect(processor.process([], [output])).toBe(true);
            expect(output[0]!.every((sample) => sample === 0)).toBe(true);
            expect(output[1]!.every((sample) => sample === 0)).toBe(true);
        }
    });

    it.each([62, 64])(
        'keeps a bowed queued replacement silent when old and new notes %s are cancelled',
        async (note) => {
            const { registry } = installWorkletGlobals<LevainProcessorLike>();
            await import('../levainProcessor');
            const Processor = registry.get('levain-processor');
            if (!Processor) {
                throw new TypeError('Expected levain-processor registration');
            }
            const processor = new Processor({ processorOptions: { wasmModule } });
            send(processor, { type: 'init' });
            loadBank(processor, 1, 'violin-1');
            send(processor, { type: 'param', name: 'humanize', value: 0 });
            send(processor, { type: 'param', name: 'ensembleTiming', value: 1 });
            send(processor, { type: 'param', name: 'legatoEnabled', value: 1 });
            vi.stubGlobal('currentFrame', 0);
            send(processor, { type: 'noteOn', note: 60, velocity: 100, channel: 2, sampleFrame: 0 });
            send(processor, { type: 'noteOn', note, velocity: 100, channel: 3, sampleFrame: 0 });
            send(processor, { type: 'noteOff', note: 60, channel: 2, sampleFrame: 0 });
            send(processor, { type: 'noteOff', note, channel: 3, sampleFrame: 0 });
            const output = makeChannels(2, FRAMES);
            for (let quantum = 0; quantum < 8; quantum++) {
                vi.stubGlobal('currentFrame', quantum * FRAMES);
                expect(processor.process([], [output])).toBe(true);
                expect(output[0]!.every((sample) => sample === 0)).toBe(true);
                expect(output[1]!.every((sample) => sample === 0)).toBe(true);
            }
            expect(posted(processor)).not.toContainEqual(expect.objectContaining({ type: 'error' }));
        }
    );

    it.each([0, 1])('hands queued same-pitch notes to one member channel with ensemble timing %s', async (timing) => {
        const { registry } = installWorkletGlobals<LevainProcessorLike>();
        await import('../levainProcessor');
        const Processor = registry.get('levain-processor');
        if (!Processor) {
            throw new TypeError('Expected levain-processor registration');
        }
        const processor = new Processor({ processorOptions: { wasmModule } });
        send(processor, { type: 'init' });
        loadBank(processor, 1, 'marimba');
        send(processor, { type: 'param', name: 'humanize', value: 0 });
        send(processor, { type: 'param', name: 'ensembleTiming', value: timing });
        send(processor, { type: 'param', name: 'legatoEnabled', value: 1 });
        vi.stubGlobal('currentFrame', 0);
        send(processor, { type: 'noteOn', note: 60, velocity: 100, channel: 2, sampleFrame: 0 });
        send(processor, { type: 'noteOn', note: 60, velocity: 100, channel: 3, sampleFrame: 0 });

        const output = makeChannels(2, FRAMES);
        expect(processor.process([], [output])).toBe(true);
        if (!processor._instance) {
            throw new TypeError('Expected an initialised engine');
        }
        expect(processor._instance.active_voices()).toBe(1);
        expect(posted(processor)).not.toContainEqual(expect.objectContaining({ type: 'error' }));
    });

    it('keeps the shipped seeded 64-note workload on one continuous legato voice', async () => {
        const { registry } = installWorkletGlobals<LevainProcessorLike>();
        await import('../levainProcessor');
        const Processor = registry.get('levain-processor');
        if (!Processor) {
            throw new TypeError('Expected levain-processor registration');
        }
        const processor = new Processor({ processorOptions: { wasmModule } });
        send(processor, { type: 'init' });
        // The benchmark's looped sustain bank has no recorded transitions.
        loadBank(processor, 1, 'violin-1', 'forward', false);
        send(processor, { type: 'param', name: 'ensembleTiming', value: 0 });
        send(processor, { type: 'param', name: 'legatoEnabled', value: 1 });
        vi.stubGlobal('currentFrame', 0);
        for (let index = 0; index < 64; index++) {
            const note = 21 + Math.floor((index * 87) / 64);
            send(processor, { type: 'noteOn', note, velocity: 100, sampleFrame: 0 });
        }
        const output = makeChannels(2, FRAMES);
        for (let quantum = 0; quantum < 128; quantum++) {
            vi.stubGlobal('currentFrame', quantum * FRAMES);
            expect(processor.process([], [output])).toBe(true);
        }
        if (!processor._instance) {
            throw new TypeError('Expected an initialised engine');
        }
        expect(output[0]!.some((sample) => Math.abs(sample) > 1e-6)).toBe(true);
        expect(processor._instance.active_voices()).toBe(1);
        expect(posted(processor)).not.toContainEqual(expect.objectContaining({ type: 'error' }));
    });

    it.each([62, 64])('delays note %s after a held predecessor ran out of samples', async (note) => {
        async function renderSecond(withSpentPredecessor: boolean): Promise<Float32Array> {
            vi.resetModules();
            const { registry } = installWorkletGlobals<LevainProcessorLike>();
            await import('../levainProcessor');
            const Processor = registry.get('levain-processor');
            if (!Processor) {
                throw new TypeError('Expected levain-processor registration');
            }
            const processor = new Processor({ processorOptions: { wasmModule } });
            send(processor, { type: 'init' });
            loadBank(processor, 1, 'marimba', 'none');
            expect(posted(processor)).toContainEqual({ type: 'sampleBankLoaded', loadToken: 1 });
            send(processor, { type: 'param', name: 'humanize', value: 0 });
            send(processor, { type: 'param', name: 'ensembleTiming', value: 1 });
            send(processor, { type: 'param', name: 'legatoEnabled', value: 1 });
            const output = makeChannels(2, FRAMES);
            let startQuantum = 0;
            if (withSpentPredecessor) {
                send(processor, { type: 'noteOn', note: 60, velocity: 100, sampleFrame: 0 });
                for (let quantum = 0; quantum < 42; quantum++) {
                    vi.stubGlobal('currentFrame', quantum * FRAMES);
                    expect(processor.process([], [output])).toBe(true);
                }
                expect(output[0]!.every((sample) => sample === 0)).toBe(true);
                startQuantum = 42;
            }
            // 62 has a recorded transition; 64 takes the synthetic-glide route.
            send(processor, { type: 'noteOn', note, velocity: 100, sampleFrame: startQuantum * FRAMES });
            const rendered = new Float32Array(8 * FRAMES);
            for (let quantum = 0; quantum < 8; quantum++) {
                vi.stubGlobal('currentFrame', (startQuantum + quantum) * FRAMES);
                expect(processor.process([], [output])).toBe(true);
                rendered.set(output[0]!, quantum * FRAMES);
            }
            expect(posted(processor)).not.toContainEqual(expect.objectContaining({ type: 'error' }));
            return rendered;
        }

        const fresh = await renderSecond(false);
        const afterSpent = await renderSecond(true);
        expect(onsetFrame(fresh)).toBeGreaterThan(0);
        expect(onsetFrame(afterSpent)).toBe(onsetFrame(fresh));
    });
    it('commits a replacement bank, frees the displaced one by message, and still sounds', async () => {
        const { registry } = installWorkletGlobals<LevainProcessorLike>();
        await import('../levainProcessor');
        const Processor = registry.get('levain-processor');
        if (!Processor) {
            throw new TypeError('Expected levain-processor registration');
        }
        const processor = new Processor({ processorOptions: { wasmModule } });
        send(processor, { type: 'init' });
        vi.stubGlobal('currentFrame', 0);

        loadBank(processor, 1, 'violin-1');
        loadBank(processor, 2, 'cello');
        expect(posted(processor)).toContainEqual({ type: 'sampleBankLoaded', loadToken: 2 });

        send(processor, { type: 'releaseRetiredBank', loadToken: 2 });

        expect(posted(processor)).not.toContainEqual(expect.objectContaining({ type: 'error' }));
        expect(posted(processor)).toContainEqual({ type: 'retiredBankReleased', loadToken: 2, done: true });

        send(processor, { type: 'noteOn', note: 60, velocity: 100 });
        const output = makeChannels(2, FRAMES);
        for (let quantum = 0; quantum < 4; quantum++) {
            processor.process([], [output]);
        }
        const peak = output[0]!.reduce((max, sample) => Math.max(max, Math.abs(sample)), 0);
        expect(peak).toBeGreaterThan(1e-6);
    });

    it('retires an aborted staged bank, frees it by message, and keeps the sounding bank', async () => {
        const { registry } = installWorkletGlobals<LevainProcessorLike>();
        await import('../levainProcessor');
        const Processor = registry.get('levain-processor');
        if (!Processor) {
            throw new TypeError('Expected levain-processor registration');
        }
        const processor = new Processor({ processorOptions: { wasmModule } });
        send(processor, { type: 'init' });
        vi.stubGlobal('currentFrame', 0);

        loadBank(processor, 1, 'violin-1');
        send(processor, { type: 'releaseRetiredBank', loadToken: 1 });
        expect(hasRetiredBank(processor)).toBe(false);

        stageBank(processor, 2, 'cello');
        send(processor, { type: 'abortSampleBank', loadToken: 2 });

        expect(hasRetiredBank(processor)).toBe(true);
        send(processor, { type: 'releaseRetiredBank', loadToken: 2 });
        expect(posted(processor)).not.toContainEqual(expect.objectContaining({ type: 'error' }));
        expect(posted(processor)).toContainEqual({ type: 'retiredBankReleased', loadToken: 2, done: true });
        expect(hasRetiredBank(processor)).toBe(false);

        send(processor, { type: 'noteOn', note: 60, velocity: 100 });
        const output = makeChannels(2, FRAMES);
        for (let quantum = 0; quantum < 4; quantum++) {
            processor.process([], [output]);
        }
        const peak = output[0]!.reduce((max, sample) => Math.max(max, Math.abs(sample)), 0);
        expect(peak).toBeGreaterThan(1e-6);
    });

    it('delays bowed realism with the fresh sample attack', async () => {
        const off = await renderFreshEnsembleAttack(64, false, 'violin-1');
        const on = await renderFreshEnsembleAttack(64, true, 'violin-1');
        for (let channel = 0; channel < 2; channel++) {
            expect(on[channel]!.subarray(0, 88)).toEqual(new Float32Array(88));
            expect(on[channel]!.subarray(88)).toEqual(off[channel]!.subarray(0, off[channel]!.length - 88));
        }
    });

    it('never emits a cancelled fresh bowed attack after its pending offset', async () => {
        const { registry } = installWorkletGlobals<LevainProcessorLike>();
        await import('../levainProcessor');
        const Processor = registry.get('levain-processor');
        if (!Processor) {
            throw new TypeError('Expected levain-processor registration');
        }
        const processor = new Processor({ processorOptions: { wasmModule } });
        send(processor, { type: 'init' });
        loadBank(processor, 1, 'violin-1');
        send(processor, { type: 'param', name: 'humanize', value: 0 });
        send(processor, { type: 'param', name: 'legatoEnabled', value: 0 });
        send(processor, { type: 'param', name: 'ensembleTiming', value: 1 });
        send(processor, { type: 'noteOn', note: 67, velocity: 100, sampleFrame: 0 });
        send(processor, { type: 'noteOff', note: 67, sampleFrame: 128 });
        const output = makeChannels(2, FRAMES);
        for (let quantum = 0; quantum < 8; quantum++) {
            vi.stubGlobal('currentFrame', quantum * FRAMES);
            expect(processor.process([], [output])).toBe(true);
            for (const channel of output) {
                expect(channel).toEqual(new Float32Array(FRAMES));
            }
        }
        expect(posted(processor)).not.toContainEqual(expect.objectContaining({ type: 'error' }));
    });

    // This direct backend parameter aligns the attack with the worklet's
    // block-start event drain; it makes no claim about the UI control range.
    it('calibrates a neutral attack to exactly one render quantum', async () => {
        const off = await renderFreshEnsembleAttack(67, false, 'marimba', 3.23);
        const on = await renderFreshEnsembleAttack(67, true, 'marimba', 3.23);
        for (let channel = 0; channel < 2; channel++) {
            const plain = off[channel]!;
            const delayed = on[channel]!;
            expect(delayed.subarray(0, FRAMES)).toEqual(new Float32Array(FRAMES));
            expect(delayed.subarray(FRAMES)).toEqual(plain.subarray(0, plain.length - FRAMES));
            expect(onsetFrame(delayed) - onsetFrame(plain)).toBe(FRAMES);
        }
    });

    it('cancels a fresh bowed attack at its calibrated first audible frame', async () => {
        const { registry } = installWorkletGlobals<LevainProcessorLike>();
        await import('../levainProcessor');
        const Processor = registry.get('levain-processor');
        if (!Processor) {
            throw new TypeError('Expected levain-processor registration');
        }
        const processor = new Processor({ processorOptions: { wasmModule } });
        send(processor, { type: 'init' });
        loadBank(processor, 1, 'violin-1');
        send(processor, { type: 'param', name: 'humanize', value: 0 });
        send(processor, { type: 'param', name: 'legatoEnabled', value: 0 });
        send(processor, { type: 'param', name: 'ensembleTiming', value: 1 });
        send(processor, { type: 'param', name: 'attackSpread', value: 3.23 });
        send(processor, { type: 'noteOn', note: 67, velocity: 100, sampleFrame: 0 });
        send(processor, { type: 'noteOff', note: 67, sampleFrame: 128 });
        const output = makeChannels(2, FRAMES);
        for (let quantum = 0; quantum < 8; quantum++) {
            vi.stubGlobal('currentFrame', quantum * FRAMES);
            expect(processor.process([], [output])).toBe(true);
            for (const channel of output) {
                expect(channel).toEqual(new Float32Array(FRAMES));
            }
        }
        expect(posted(processor)).not.toContainEqual(expect.objectContaining({ type: 'error' }));
    });

    it.each([undefined, 3])(
        'keeps the prior same-pitch violin tail unchanged when channel %s cancels an unheard retrigger',
        async (channel) => {
            async function renderTail(cancelPending: boolean): Promise<Float32Array[]> {
                vi.resetModules();
                const { registry } = installWorkletGlobals<LevainProcessorLike>();
                await import('../levainProcessor');
                const Processor = registry.get('levain-processor');
                if (!Processor) {
                    throw new TypeError('Expected levain-processor registration');
                }
                const processor = new Processor({ processorOptions: { wasmModule } });
                send(processor, { type: 'init' });
                loadBank(processor, 1, 'violin-1');
                expect(posted(processor)).toContainEqual({ type: 'sampleBankLoaded', loadToken: 1 });
                send(processor, { type: 'param', name: 'humanize', value: 0 });
                send(processor, { type: 'param', name: 'legatoEnabled', value: 0 });
                send(processor, { type: 'param', name: 'ensembleTiming', value: 1 });
                send(processor, { type: 'param', name: 'attackSpread', value: 3.23 });
                send(processor, { type: 'noteOn', note: 67, velocity: 100, channel, sampleFrame: 0 });
                const output = makeChannels(2, FRAMES);
                for (let quantum = 0; quantum < 8; quantum++) {
                    vi.stubGlobal('currentFrame', quantum * FRAMES);
                    expect(processor.process([], [output])).toBe(true);
                }
                expect(output[0]!.some((sample) => Math.abs(sample) > 1e-6)).toBe(true);
                vi.stubGlobal('currentFrame', 8 * FRAMES);
                send(processor, { type: 'noteOff', note: 67, channel, sampleFrame: 8 * FRAMES });
                expect(processor.process([], [output])).toBe(true);
                vi.stubGlobal('currentFrame', 9 * FRAMES);
                if (cancelPending) {
                    send(processor, { type: 'noteOn', note: 67, velocity: 100, channel, sampleFrame: 9 * FRAMES });
                }
                expect(processor.process([], [output])).toBe(true);
                if (cancelPending) {
                    send(processor, { type: 'noteOff', note: 67, channel, sampleFrame: 10 * FRAMES });
                }
                const rendered = makeChannels(2, 8 * FRAMES);
                for (let quantum = 0; quantum < 8; quantum++) {
                    vi.stubGlobal('currentFrame', (10 + quantum) * FRAMES);
                    expect(processor.process([], [output])).toBe(true);
                    for (let side = 0; side < 2; side++) {
                        rendered[side]!.set(output[side]!, quantum * FRAMES);
                    }
                }
                expect(posted(processor)).not.toContainEqual(expect.objectContaining({ type: 'error' }));
                expect(posted(processor)).not.toContainEqual(expect.objectContaining({ type: 'sampleBankError' }));
                return rendered;
            }

            const cancelled = await renderTail(true);
            const reference = await renderTail(false);
            for (let side = 0; side < 2; side++) {
                expect(reference[side]!.some((sample) => Math.abs(sample) > 1e-6)).toBe(true);
                const maxDifference = cancelled[side]!.reduce(
                    (maximum, sample, frame) => Math.max(maximum, Math.abs(sample - reference[side]![frame]!)),
                    0
                );
                expect(
                    maxDifference,
                    `channel ${channel}, output ${side}: cancelling an unheard note must leave the prior tail intact`
                ).toBe(0);
            }
        }
    );

    it('keeps a stolen incoming sample silent until its ensemble offset while the old voice fades', async () => {
        const sounding = await renderStolenAttack(0.5);
        const silent = await renderStolenAttack(0);
        expect(sounding.subarray(0, 476)).toEqual(silent.subarray(0, 476));
        const difference = sounding.map((sample, frame) => sample - silent[frame]!);
        expect(difference.subarray(476).some((sample) => Math.abs(sample) > 1e-6)).toBe(true);
        expect(silent.subarray(0, 48).every((sample) => sample > 1e-6)).toBe(true);
    });

    it('spreads compiled sample attacks by pitch and replays the same shifted stereo PCM', async () => {
        const pitches = [48, 55, 60, 64, 67, 72];
        const offsets: number[] = [];
        for (const note of pitches) {
            const off = await renderFreshEnsembleAttack(note, false);
            const on = await renderFreshEnsembleAttack(note, true);
            const replay = await renderFreshEnsembleAttack(note, true);
            const delay = onsetFrame(on[0]!) - onsetFrame(off[0]!);

            expect(delay, `note ${note} must not precede its ensemble-off attack`).toBeGreaterThanOrEqual(0);
            expect(delay, `note ${note} must stay within the 12 ms spread at 48 kHz`).toBeLessThanOrEqual(576);
            for (let channel = 0; channel < 2; channel++) {
                const offChannel = off[channel]!;
                const onChannel = on[channel]!;
                expect(onsetFrame(onChannel) - onsetFrame(offChannel)).toBe(delay);
                expect(onChannel.subarray(delay), `note ${note}, channel ${channel}: only onset may change`).toEqual(
                    offChannel.subarray(0, offChannel.length - delay)
                );
            }
            expect(replay, `note ${note} must replay identically in a fresh processor`).toEqual(on);
            offsets.push(delay);
        }
        expect(new Set(offsets).size, `pitch offsets: ${offsets.join(', ')}`).toBeGreaterThan(3);
        console.info('Shipped Levain ensemble onset offsets (frames):', offsets);
    });
});
