import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';

import { createDeviceReadinessDiagnostics } from '../../engine/deviceReadinessDiagnostics';
import { TrackNode, type TrackNodeDeps } from '../../engine/TrackNode';
import { createEngineDeviceCollaborators } from '../../repositories/webAudioEngine/createEngineDeviceCollaborators';
import { installWorkletGlobals, makeChannels } from '../../testing/wasmViewGrowthHarness';

type CrumbsProcessorLike = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> };
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
};

const SAMPLE_RATE = 48_000;
const FRAMES = 128;
const SAMPLE_FRAMES = 512;
const wasmModule = new WebAssembly.Module(readFileSync(resolve(process.cwd(), 'public/wasm/daw-dsp/daw_dsp_bg.wasm')));
let processor: CrumbsProcessorLike | undefined;

function send(target: CrumbsProcessorLike, data: unknown): void {
    const listener = target.port.onmessage;
    if (!listener) {
        throw new Error('The real Crumbs processor has no message listener');
    }
    listener({ data });
}

function stereoFixture() {
    const left = new Float32Array(SAMPLE_FRAMES);
    const right = new Float32Array(SAMPLE_FRAMES);
    const interleaved = new Float32Array(SAMPLE_FRAMES * 2);
    for (let frame = 0; frame < SAMPLE_FRAMES; frame++) {
        // The left follows the irregular native Rust sample oracle; the right
        // is independently shaped so mono fanout or a channel swap cannot pass.
        const leftValue = 0.6 * Math.sin(frame * 0.11) + 0.3 * Math.cos(frame * 0.037) + 0.1 * Math.sin(frame * 0.29);
        const rightValue = 0.3 * Math.sin(frame * 0.071) - 0.2 * Math.cos(frame * 0.133);
        left[frame] = leftValue;
        right[frame] = rightValue;
        interleaved[frame * 2] = leftValue;
        interleaved[frame * 2 + 1] = rightValue;
    }
    return { left, right, interleaved };
}

function expectSourceFrames(rendered: Float32Array, expected: Float32Array): void {
    expect(rendered.length).toBe(FRAMES);
    expect(rendered.every(Number.isFinite)).toBe(true);
    let strongestFrame = 0;
    for (let frame = 1; frame < expected.length; frame++) {
        if (Math.abs(expected[frame]!) > Math.abs(expected[strongestFrame]!)) {
            strongestFrame = frame;
        }
    }
    // Velocity and centre-pan gain may scale the source; neither may change
    // its frame identity. Silence cannot satisfy this positive scale bound.
    const scale = rendered[strongestFrame]! / expected[strongestFrame]!;
    expect(scale).toBeGreaterThan(0.05);
    expect(scale).toBeLessThan(2);
    for (let frame = 0; frame < FRAMES; frame++) {
        expect(Math.abs(rendered[frame]! - expected[frame]! * scale)).toBeLessThan(1e-4);
    }
}

afterEach(() => {
    try {
        if (processor?.port.onmessage) {
            send(processor, { type: 'dispose' });
        }
    } finally {
        processor = undefined;
        vi.unstubAllGlobals();
        vi.resetModules();
    }
});

describe('shipped Crumbs sample commit and audio', () => {
    it('acknowledges actual stereo sample storage and renders its next source frames through committed WASM', async () => {
        // Only the worklet construction, message-port endpoint and frame clock
        // are hosted here. The processor, generated glue and DSP are real.
        const { registry } = installWorkletGlobals<CrumbsProcessorLike>();
        await import('../crumbsProcessor');
        const Processor = registry.get('crumbs-processor');
        if (!Processor) {
            throw new Error('The production Crumbs processor did not register');
        }
        processor = new Processor({ processorOptions: { wasmModule } });
        send(processor, { type: 'init' });
        expect(processor.port.postMessage).toHaveBeenCalledWith({ type: 'ready' });

        send(processor, { type: 'noteOn', note: 60, velocity: 100 });
        const emptyOutput = makeChannels(2, FRAMES);
        expect(processor.process([], [emptyOutput])).toBe(true);
        expect(emptyOutput).toEqual(makeChannels(2, FRAMES));

        const source = stereoFixture();
        const originalLeft = source.left.slice();
        const originalRight = source.right.slice();
        const originalInterleaved = source.interleaved.slice();
        const upload = source.interleaved.slice();
        send(processor, { type: 'mode', mode: 'quick' });
        send(processor, { type: 'param', name: 'attack', value: 0 });
        send(processor, { type: 'loadSample', loadToken: 7, data: upload, channels: 2, sampleRate: SAMPLE_RATE });
        expect(processor.port.postMessage).toHaveBeenCalledWith({
            type: 'sampleLoaded',
            loadToken: 7,
            droppedWrites: 0,
        });
        send(processor, { type: 'noteOn', note: 60, velocity: 100 });

        for (let block = 0; block < 2; block++) {
            vi.stubGlobal('currentFrame', (block + 1) * FRAMES);
            const output = makeChannels(2, FRAMES);
            expect(processor.process([], [output])).toBe(true);
            const left = output[0];
            const right = output[1];
            if (!left || !right) {
                throw new Error('Expected both processor output channels');
            }
            const start = block * FRAMES;
            expectSourceFrames(left, source.left.slice(start, start + FRAMES));
            expectSourceFrames(right, source.right.slice(start, start + FRAMES));
            expect(right).not.toEqual(left);
        }
        expect(processor.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
        expect(processor.port.postMessage).not.toHaveBeenCalledWith(
            expect.objectContaining({ type: 'sampleLoadError' })
        );
        expect(upload).toEqual(originalInterleaved);
        expect(source.interleaved).toEqual(originalInterleaved);
        expect(source.left).toEqual(originalLeft);
        expect(source.right).toEqual(originalRight);
    });
    it('keeps a retired processor silent and renders only the replacement processor sample', async () => {
        const { registry } = installWorkletGlobals<CrumbsProcessorLike>();
        await import('../crumbsProcessor');
        const Processor = registry.get('crumbs-processor');
        if (!Processor) {
            throw new Error('The production Crumbs processor did not register');
        }
        processor = new Processor({ processorOptions: { wasmModule } });
        const old = processor;
        send(old, { type: 'init' });
        send(old, { type: 'param', name: 'attack', value: 0 });
        send(old, {
            type: 'loadSample',
            loadToken: 1,
            data: new Float32Array(4096).fill(0.25),
            channels: 1,
            sampleRate: SAMPLE_RATE,
        });
        send(old, { type: 'noteOn', note: 60, velocity: 100 });
        const audible = makeChannels(2, FRAMES);
        expect(old.process([], [audible])).toBe(true);
        expect(audible[0]![FRAMES - 1]).toBeGreaterThan(0.05);
        const lateDelivery = old.port.onmessage;
        const context = createMockAudioContext();
        const deps: TrackNodeDeps = {
            context: context as unknown as AudioContext,
            masterGainNode: context.createGain() as unknown as GainNode,
            getBusGainNode: vi.fn(),
            getTrackGainNode: vi.fn(),
            getSendsForTrack: vi.fn(() => []),
            pendingDevicePromises: new Set(),
            readinessDiagnostics: createDeviceReadinessDiagnostics(),
            collaborators: createEngineDeviceCollaborators(() => false).collaborators,
        };
        const track = new TrackNode('track-1', deps);
        const carrier = context.createGain();
        track.strip.deviceNodes.push({
            deviceId: 'crumbs',
            type: 'builtin-crumbs',
            nodes: [carrier],
            inputNode: carrier,
            outputNode: carrier,
            dispose: () => send(old, { type: 'dispose' }),
        });
        const token = Symbol('root');
        expect(track.retireCrumbsWorklets(token)).toEqual({ found: true, changed: true });
        lateDelivery?.({
            data: {
                type: 'loadSample',
                loadToken: 2,
                data: new Float32Array(4096).fill(0.8),
                channels: 1,
                sampleRate: SAMPLE_RATE,
            },
        });
        expect(old.process([], [makeChannels(2, FRAMES)])).toBe(false);

        vi.spyOn(track, 'addDevice').mockImplementation((deviceId, type) => {
            processor = new Processor({ processorOptions: { wasmModule } });
            const node = context.createGain();
            track.strip.deviceNodes.push({ deviceId, type, nodes: [node], inputNode: node, outputNode: node });
            return true;
        });
        expect(track.rehydrateRetiredCrumbsWorklets(token)).toEqual(['crumbs']);
        const replacement = processor;
        if (replacement === old) {
            throw new Error('Replacement processor was not admitted');
        }
        send(replacement, { type: 'init' });
        send(replacement, { type: 'param', name: 'attack', value: 0 });
        send(replacement, { type: 'noteOn', note: 60, velocity: 100 });
        const empty = makeChannels(2, FRAMES);
        expect(replacement.process([], [empty])).toBe(true);
        expect(empty).toEqual(makeChannels(2, FRAMES));
        send(replacement, {
            type: 'loadSample',
            loadToken: 3,
            data: new Float32Array(4096).fill(-0.25),
            channels: 1,
            sampleRate: SAMPLE_RATE,
        });
        send(replacement, { type: 'padAuditionOn', note: 60, velocity: 100, auditionId: 1 });
        const different = makeChannels(2, FRAMES);
        expect(replacement.process([], [different])).toBe(true);
        expect(different[0]![FRAMES - 1]).toBeLessThan(-0.05);
        expect(different[1]![FRAMES - 1]).toBeLessThan(-0.05);
    });
    it('ends the pad audition while both transport pitches keep rendering', async () => {
        const { registry } = installWorkletGlobals<CrumbsProcessorLike>();
        await import('../crumbsProcessor');
        const Processor = registry.get('crumbs-processor');
        if (!Processor) {
            throw new Error('The production Crumbs processor did not register');
        }
        processor = new Processor({ processorOptions: { wasmModule } });
        const target = processor;
        send(target, { type: 'init' });
        send(target, { type: 'param', name: 'attack', value: 0 });
        send(target, { type: 'param', name: 'release', value: 0 });
        send(target, {
            type: 'loadSample',
            loadToken: 1,
            data: new Float32Array(4096).fill(0.25),
            channels: 1,
            sampleRate: SAMPLE_RATE,
        });
        expect(target.port.postMessage).toHaveBeenCalledWith({
            type: 'sampleLoaded',
            loadToken: 1,
            droppedWrites: 0,
        });

        function renderLastFrame() {
            const output = makeChannels(2, FRAMES);
            expect(target.process([], [output])).toBe(true);
            return output[0]?.[FRAMES - 1];
        }

        send(target, { type: 'noteOn', note: 67, velocity: 70 });
        const sentinel = renderLastFrame()!;
        expect(sentinel).toBeGreaterThan(0.05);
        send(target, { type: 'noteOn', note: 60, velocity: 40 });
        const transport = renderLastFrame()!;
        expect(transport).toBeGreaterThan(sentinel + 0.02);
        send(target, { type: 'padAuditionOn', note: 60, velocity: 127, auditionId: 1 });
        expect(renderLastFrame()).toBeGreaterThan(transport + 0.1);

        send(target, { type: 'padAuditionOff', auditionId: 1 });
        expect(renderLastFrame()).toBeCloseTo(transport, 5);
        send(target, { type: 'noteOff', note: 60 });
        expect(renderLastFrame()).toBeCloseTo(sentinel, 5);
        send(target, { type: 'noteOff', note: 67 });
        expect(renderLastFrame()).toBe(0);
    });

    it('keeps a same-channel same-pitch source sounding when another source releases its voice', async () => {
        const { registry } = installWorkletGlobals<CrumbsProcessorLike>();
        await import('../crumbsProcessor');
        const Processor = registry.get('crumbs-processor');
        if (!Processor) {
            throw new Error('The production Crumbs processor did not register');
        }
        processor = new Processor({ processorOptions: { wasmModule } });
        const target = processor;
        const survivorControl = new Processor({ processorOptions: { wasmModule } });

        function prepare(instance: CrumbsProcessorLike): void {
            send(instance, { type: 'init' });
            send(instance, { type: 'param', name: 'attack', value: 0 });
            send(instance, { type: 'param', name: 'release', value: 0 });
            send(instance, {
                type: 'loadSample',
                loadToken: 1,
                data: new Float32Array(4096).fill(0.25),
                channels: 1,
                sampleRate: SAMPLE_RATE,
            });
            expect(instance.port.postMessage).toHaveBeenCalledWith({
                type: 'sampleLoaded',
                loadToken: 1,
                droppedWrites: 0,
            });
        }

        function render(instance: CrumbsProcessorLike): Float32Array[] {
            const output = makeChannels(2, FRAMES);
            expect(instance.process([], [output])).toBe(true);
            return output;
        }

        try {
            prepare(target);
            prepare(survivorControl);

            // Two sources play the same pitch on the same MIDI channel. The
            // expected survivor sounds alone in the control at its own
            // velocity, so only the source-owned voice identity can tell their
            // releases apart.
            send(target, { type: 'noteOn', note: 60, velocity: 100, channel: 3, voiceId: 101 });
            send(target, { type: 'noteOn', note: 60, velocity: 60, channel: 3, voiceId: 202 });
            send(survivorControl, { type: 'noteOn', note: 60, velocity: 60, channel: 3, voiceId: 202 });

            const bothSources = render(target);
            const survivorOpening = render(survivorControl);
            expect(survivorOpening[0]![FRAMES - 1]).toBeGreaterThan(0.05);
            expect(bothSources[0]![FRAMES - 1]).toBeGreaterThan(survivorOpening[0]![FRAMES - 1]! * 1.5);

            send(target, { type: 'noteOff', note: 60, channel: 3, voiceId: 101 });
            const remainingSource = render(target);
            const survivorSustaining = render(survivorControl);
            expect(remainingSource).toEqual(survivorSustaining);

            send(target, { type: 'noteOff', note: 60, channel: 3, voiceId: 202 });
            expect(render(target)[0]?.[FRAMES - 1]).toBe(0);
        } finally {
            send(survivorControl, { type: 'dispose' });
        }
    });
});
