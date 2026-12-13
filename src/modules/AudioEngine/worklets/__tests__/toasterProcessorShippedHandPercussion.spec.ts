import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';

import { getToasterPresetDeviceState, prepareOfflineToaster } from '#/modules/Toaster/useCases';

import { installWorkletGlobals, makeChannels } from '../../testing/wasmViewGrowthHarness';

type ToasterProcessor = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> };
    process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
};

const FRAMES = 128;

const HITS = [
    { name: 'Guiro', preset: 'latin-bread', pad: 7 },
    { name: 'Shekere', preset: 'afrobeat', pad: 6 },
    { name: 'Cabasa', preset: 'latin-bread', pad: 11 },
    { name: 'Shaker', preset: 'latin-bread', pad: 13 },
] as const;

function renderHit(
    processor: ToasterProcessor,
    state: unknown,
    pad: number,
    sampleRate: number,
    velocity: number
): Float32Array {
    const onMessage = processor.port.onmessage;
    if (!onMessage) {
        throw new Error('Expected the Toaster worklet to handle port messages');
    }
    const postMessage = (data: unknown): void => onMessage({ data });
    prepareOfflineToaster({ deviceId: 'hand-percussion', deviceState: state, port: { postMessage } as MessagePort });

    for (const name of ['reverb_mix', 'delay_mix', 'lofi_mix']) {
        postMessage({ type: 'param', name, value: 0 });
    }
    postMessage({ type: 'param', name: 'master_gain', value: 1 });
    for (const [name, value] of [
        ['volume', 0.8],
        ['pan', 0],
        ['tune', 0],
        ['decay', 0.5],
        ['tone', 0.5],
        ['drive', 0],
        ['send_reverb', 0],
        ['send_delay', 0],
    ] as const) {
        postMessage({ type: 'padParam', pad, name, value });
    }

    postMessage({ type: 'noteOn', pad, velocity, note: 60, sampleFrame: FRAMES });
    const outputs = makeChannels(2, FRAMES);
    expect(processor.process([], [outputs])).toBe(true);
    expect(outputs.every((channel) => channel.every((sample) => sample === 0))).toBe(true);
    const blocks = Math.ceil((0.25 * sampleRate) / FRAMES);
    const pcm = new Float32Array(blocks * FRAMES);
    for (let block = 0; block < blocks; block++) {
        vi.stubGlobal('currentFrame', FRAMES * (block + 1));
        expect(processor.process([], [outputs])).toBe(true);
        pcm.set(outputs[0]!, block * FRAMES);
    }
    expect(processor.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    return pcm;
}

function energyEnvelope(pcm: Float32Array, sampleRate: number): { energy: number; bins: number[] } {
    const width = Math.round(sampleRate / 100);
    const bins = [];
    let total = 0;
    for (let i = 0; i < pcm.length; i += width) {
        const energy = pcm.subarray(i, i + width).reduce((sum, sample) => sum + sample * sample, 0);
        bins.push(energy);
        total += energy;
    }
    return { energy: total, bins: bins.map((energy) => energy / total) };
}

function distance(a: number[], b: number[]): number {
    return a.reduce((sum, value, index) => sum + Math.abs(value - b[index]!), 0);
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
});

it.each([44100, 48000, 96000])('renders distinct factory motion at %i Hz through shipped WASM', async (rate) => {
    const wasmModule = new WebAssembly.Module(readFileSync(resolve('public/wasm/daw-dsp/daw_dsp_bg.wasm')));
    const { registry } = installWorkletGlobals<ToasterProcessor>();
    await import('../toasterProcessor');
    const Processor = registry.get('toaster-processor');
    if (!Processor) {
        throw new Error('Expected toaster-processor registration');
    }

    const render = (state: unknown, pad: number, velocity: number): Float32Array => {
        vi.stubGlobal('currentFrame', 0);
        vi.stubGlobal('sampleRate', rate);
        const p = new Processor({ processorOptions: { wasmModule } });
        p.port.onmessage?.({ data: { type: 'init' } });
        expect(p.port.postMessage).toHaveBeenCalledWith({ type: 'ready' });
        const pcm = renderHit(p, state, pad, rate, velocity);
        p.port.onmessage?.({ data: { type: 'dispose' } });
        expect(pcm.every(Number.isFinite)).toBe(true);
        expect(pcm.some((sample) => Math.abs(sample) > 0.001)).toBe(true);
        return pcm;
    };

    const hits = HITS.map(({ name, preset, pad }) => {
        const state = getToasterPresetDeviceState(preset);
        if (!state) {
            throw new Error('Missing factory preset ' + preset);
        }
        const saved: unknown = JSON.parse(JSON.stringify(state));
        const soft = render(saved, pad, 32);
        const hard = render(saved, pad, 110);
        return {
            name,
            soft: energyEnvelope(soft, rate),
            hard: energyEnvelope(hard, rate),
            hash: createHash('sha256').update(Buffer.from(hard.buffer)).digest('hex'),
        };
    });

    expect(new Set(hits.map(({ hash }) => hash)).size, 'distinct PCM under identical controls').toBe(HITS.length);
    for (const [index, hit] of hits.entries()) {
        expect(hit.hard.energy, hit.name).toBeGreaterThan(4 * hit.soft.energy);
        for (const other of hits.slice(index + 1)) {
            const context = hit.name + ' / ' + other.name;
            // Require at least 5% of normalized energy to fall in different 10 ms bins.
            expect(distance(hit.soft.bins, other.soft.bins), context).toBeGreaterThan(0.1);
            expect(distance(hit.hard.bins, other.hard.bins), context).toBeGreaterThan(0.1);
        }
    }
});
