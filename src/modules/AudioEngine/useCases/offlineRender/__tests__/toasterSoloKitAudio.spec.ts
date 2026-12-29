/**
 * A solo-gated Toaster pad must not be heard through the kit's shared reverb and
 * delay, which leave through the folder strip the soloed pad keeps open.
 * Measured in samples.
 *
 * The export path is production code: `renderOffline`, its mix plan, solo gates,
 * strips, routing, pad-output wiring and note scheduling, into the real Toaster
 * processor running the shipped WASM. Only device-chain construction is replaced,
 * because the graph model (`nullTestRenderHarness`) has no multi-output worklet
 * node: the processor runs just before the graph renders and each of its outputs
 * feeds the graph where the Toaster node's output would.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { createNoopAudioDeviceRuntimeSink } from '#/helpers/__tests__/audioDeviceRuntimeSink.mock';
import { defaultSoloModeState, soloModeStore, type Track } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { createGrooveMidiEventProjector, shouldPlayMidiEvent } from '#/modules/MIDI/useCases';
import { getToasterPresetDeviceState, prepareOfflineToaster } from '#/modules/Toaster/useCases';

import { importWorkletProcessor } from '../../../testing/importWorkletProcessor';
import { installWorkletGlobals, makeChannels } from '../../../testing/wasmViewGrowthHarness';
import { configureAudioDeviceRuntimeSink } from '../../configureAudioDeviceRuntimeSink';

import { createNullTestRenderHarness, nullTest, type RenderedBuffer } from './nullTestRenderHarness';

import type { DeviceNodeEntry } from '../../buildDeviceChain';

type ToasterProcessorLike = {
    port: { onmessage: ((event: { data: unknown }) => void) | null };
    process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
};

type ProcessorConstructor = new (...args: unknown[]) => ToasterProcessorLike;

const SAMPLE_RATE = 48_000;
const QUANTUM = 128;
const DURATION_SECONDS = 1;
const FRAMES = SAMPLE_RATE * DURATION_SECONDS;
const PAD_OUTPUTS = 16;
const RESIDUAL_BUDGET_DBFS = -90;
/** Pads A, B and C of the kit, in child order. */
const PAD_IDS = ['pad-a', 'pad-b', 'pad-c'];

const mocks = vi.hoisted(() => ({
    resolveRenderContext: vi.fn(),
    buildDeviceChain: vi.fn(),
    runKits: vi.fn<() => void>(),
}));

vi.mock('../resolveRenderContext', () => ({ resolveRenderContext: mocks.resolveRenderContext }));
vi.mock('../../buildDeviceChain', () => ({ buildDeviceChain: mocks.buildDeviceChain }));
vi.mock('../renderWithTimeout', () => ({
    renderWithTimeout: (context: OfflineAudioContext) => {
        mocks.runKits();
        return context.startRendering();
    },
}));

registerDeviceEnginePorts();

const { registry } = installWorkletGlobals<ToasterProcessorLike>();
await importWorkletProcessor('toaster-processor');
const registered = registry.get('toaster-processor');
if (!registered) {
    throw new Error('Expected toaster-processor registration');
}
const ToasterProcessor: ProcessorConstructor = registered;
const wasmModule = new WebAssembly.Module(readFileSync(resolve('public/wasm/daw-dsp/daw_dsp_bg.wasm')));

const harness = createNullTestRenderHarness();
harness.installWorkletGlobals({ sampleRate: SAMPLE_RATE });
vi.stubGlobal('OfflineAudioContext', harness.OfflineAudioContext);

const { renderOffline } = await import('../../renderOffline');

/** Note-ons the render posted to the kit, as pad indexes. */
let postedPads: number[] = [];

type KitContext = InstanceType<typeof harness.OfflineAudioContext>;

/** A Toaster instance behind the device-chain seam: real processor, real kit messages. */
function createKit(context: KitContext, sends: number): DeviceNodeEntry['strategy'] & { main: unknown } {
    const processor = new ToasterProcessor({ processorOptions: { wasmModule } });
    const post = (data: unknown): void => processor.port.onmessage?.({ data });
    post({ type: 'init' });
    prepareOfflineToaster({
        deviceId: 'kit',
        deviceState: getToasterPresetDeviceState('init'),
        port: { postMessage: post } as MessagePort,
    });
    post({ type: 'param', name: 'reverb_mix', value: 0.8 });
    post({ type: 'param', name: 'delay_mix', value: 0.8 });
    post({ type: 'param', name: 'delay_time', value: 200 });
    post({ type: 'param', name: 'delay_feedback', value: 0.4 });
    for (let pad = 0; pad < PAD_IDS.length; pad++) {
        // A short dry sound, so what is left late in the render is the shared effects.
        post({ type: 'padParam', pad, name: 'decay', value: 0.05 });
        post({ type: 'padParam', pad, name: 'send_reverb', value: sends });
        post({ type: 'padParam', pad, name: 'send_delay', value: sends });
    }

    // Output 0 is the kit's main bus; outputs 1 to 16 are the pads' dry outputs.
    const outputs = Array.from({ length: 1 + PAD_OUTPUTS }, () => ({
        left: new Float32Array(FRAMES),
        right: new Float32Array(FRAMES),
    }));
    mocks.runKits.mockImplementation(() => {
        const block = outputs.map(() => makeChannels(2, QUANTUM));
        for (let frame = 0; frame < FRAMES; frame += QUANTUM) {
            vi.stubGlobal('currentFrame', frame);
            processor.process([], block);
            for (const [index, output] of outputs.entries()) {
                const count = Math.min(QUANTUM, FRAMES - frame);
                output.left.set(block[index]![0]!.subarray(0, count), frame);
                output.right.set(block[index]![1]!.subarray(0, count), frame);
            }
        }
    });

    return {
        main: context.createSignalSource(outputs[0]!),
        connectPadOutput: (pad: number, destination: AudioNode) => {
            context.createSignalSource(outputs[pad + 1]!).connect(destination);
        },
        setPadDryRouted: (pad: number, routed: boolean) => post({ type: 'padDryRouted', pad, routed }),
        noteOn: ({ noteOrPad, velocity, midiNote, sampleFrame }) => {
            postedPads.push(noteOrPad);
            post({ type: 'noteOn', pad: noteOrPad, velocity, note: midiNote, sampleFrame });
        },
    } as DeviceNodeEntry['strategy'] & { main: unknown };
}

function clipFor(trackId: string): Track['clips'][number] {
    return {
        id: `clip-${trackId}`,
        trackId,
        type: 'midi',
        name: trackId,
        startBeat: 0,
        endBeat: 2,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#fff',
        locked: false,
        muted: false,
    };
}

/**
 * pad-a, pad-b, pad-c -> Toaster folder -> drums bus -> master, unless
 * `outputs` sends a pad elsewhere. `sink` is a muted bus: a pad sent there is
 * not heard dry, while its notes still reach the kit.
 */
function session(
    soloed: readonly string[],
    outputs: Record<string, string>,
    soloSafe: readonly string[],
    hostClip = false,
    disabledPads: readonly string[] = []
): Track[] {
    const track = (id: string, kind: Track['kind'], over: Partial<Track>): Track => ({
        ...createTrack({ id, name: id, kind, withoutDefaultDevice: true }),
        gain: 1,
        soloSafe: soloSafe.includes(id),
        soloed: soloed.includes(id),
        ...over,
    });
    return [
        track('toaster', 'folder', {
            outputId: 'drums',
            devices: [{ id: 'kit', name: 'Toaster', type: 'toaster', bypassed: false, parameterValues: {} }],
            clips: hostClip ? [clipFor('toaster')] : [],
        }),
        ...PAD_IDS.map((id) =>
            track(id, 'midi', {
                parentId: 'toaster',
                outputId: outputs[id] ?? 'toaster',
                disabled: disabledPads.includes(id),
                clips: [clipFor(id)],
            })
        ),
        track('drums', 'bus', {}),
        track('sink', 'bus', { muted: true }),
    ];
}

type KitRender = { buffer: RenderedBuffer; pads: number[] };

/** Each pad in `playing` hits once, a quarter beat after the one before it. */
async function renderKit({
    soloed = [],
    playing = PAD_IDS,
    sends = 0.8,
    outputs = {},
    soloSafe = [],
    hostPitches = [],
    disabledPads = [],
}: {
    soloed?: readonly string[];
    playing?: readonly string[];
    sends?: number;
    outputs?: Record<string, string>;
    soloSafe?: readonly string[];
    hostPitches?: readonly number[];
    disabledPads?: readonly string[];
}): Promise<KitRender> {
    postedPads = [];
    const notesByClipId = Object.fromEntries(
        PAD_IDS.map((id, index) => {
            const note = { id: `note-${id}`, pitch: 60, startBeat: index * 0.25, duration: 0.1, velocity: 110 };
            return [`clip-${id}`, [note].filter(() => playing.includes(id))];
        })
    );
    if (hostPitches.length > 0) {
        notesByClipId['clip-toaster'] = hostPitches.map((pitch, index) => ({
            id: `host-note-${pitch}`,
            pitch,
            startBeat: index * 0.25,
            duration: 0.1,
            velocity: 110,
        }));
    }
    mocks.resolveRenderContext.mockReturnValue({
        tracks: { tracks: session(soloed, outputs, soloSafe, hostPitches.length > 0, disabledPads) },
        midi: { probabilitySeed: 1, notesByClipId, ccByClipId: {}, pitchBendByClipId: {} },
        transport: null,
        defaultTempo: 120,
        changes: [],
        durationSeconds: DURATION_SECONDS,
        projectMidiEvents: createGrooveMidiEventProjector(null),
        selectMidiEventProbability: shouldPlayMidiEvent,
        projectChordPitch: ({ pitch }: { pitch: number }) => pitch,
        projectPpqEndpoints: ({ startPpq, endPpq }: { startPpq: number; endPpq: number }) => {
            const startSamples = Math.round((startPpq / 120) * 60 * SAMPLE_RATE);
            const endSamples = Math.round((endPpq / 120) * 60 * SAMPLE_RATE);
            return { startSamples, endSamples };
        },
        resolveTempoAtBeat: ({ defaultTempo }: { defaultTempo: number }) => defaultTempo,
        processYeastMidi: undefined,
    });
    mocks.buildDeviceChain.mockImplementation(
        (context: KitContext, devices: Track['devices'], input: AudioNode, output: AudioNode) => {
            input.connect(output);
            // Pad-output routing reads the destination's context; the model's nodes carry none.
            Object.assign(input, { context });
            const toaster = devices.find((device) => device.type === 'toaster');
            if (!toaster) {
                return Promise.resolve([]);
            }
            const kit = createKit(context, sends);
            (kit.main as AudioNode).connect(output);
            return Promise.resolve([
                {
                    deviceId: toaster.id,
                    deviceType: toaster.type,
                    node: { inputNode: input, outputNode: output, nodes: [] },
                    strategy: kit,
                    contributesAudio: true,
                    instrumentControls: { noteOn: kit.noteOn, noteOff: () => undefined },
                },
            ]);
        }
    );
    const buffer = await renderOffline({ durationBeats: DURATION_SECONDS * 2, sampleRate: SAMPLE_RATE });
    return { buffer, pads: [...postedPads].sort((left, right) => left - right) };
}

function expectSameAudio(actual: RenderedBuffer, expected: RenderedBuffer): void {
    const result = nullTest({ a: expected, b: actual });
    expect(result.signalPeakDbfs).toBeGreaterThan(-40);
    expect(result.residualPeakDbfs).toBeLessThanOrEqual(RESIDUAL_BUDGET_DBFS);
}

function peakFrom(buffer: RenderedBuffer, seconds: number): number {
    const tail = buffer.getChannelData(0).subarray(seconds * SAMPLE_RATE);
    return tail.reduce((peak, sample) => Math.max(peak, Math.abs(sample)), 0);
}

describe('exported Toaster kit under solo', () => {
    beforeEach(() => {
        configureAudioDeviceRuntimeSink(createNoopAudioDeviceRuntimeSink());
        soloModeStore.set(defaultSoloModeState);
    });

    it('renders a soloed pad as a kit in which only that pad has notes', async () => {
        const soloed = await renderKit({ soloed: ['pad-a'] });
        const alone = await renderKit({ playing: ['pad-a'] });

        expectSameAudio(soloed.buffer, alone.buffer);
        expect(soloed.pads).toEqual([0]);
    });

    it("keeps the soloed pad's own reverb and delay", async () => {
        const soloed = await renderKit({ soloed: ['pad-a'] });
        const dry = await renderKit({ soloed: ['pad-a'], sends: 0 });

        expect(peakFrom(dry.buffer, 0.8)).toBeLessThan(0.0001);
        expect(peakFrom(soloed.buffer, 0.8)).toBeGreaterThan(0.001);
    });

    it('renders two soloed pads as a kit in which only those pads have notes', async () => {
        const soloed = await renderKit({ soloed: ['pad-a', 'pad-b'] });
        const alone = await renderKit({ playing: ['pad-a', 'pad-b'] });

        expectSameAudio(soloed.buffer, alone.buffer);
        expect(soloed.pads).toEqual([0, 1]);
    });

    it('keeps the number of the last pad when the pads before it are withheld', async () => {
        const soloed = await renderKit({ soloed: ['pad-c'] });
        const alone = await renderKit({ playing: ['pad-c'] });

        expect(soloed.pads).toEqual([2]);
        expectSameAudio(soloed.buffer, alone.buffer);
    });

    it.each(['toaster', 'drums'])('plays every pad when %s is soloed', async (soloedId) => {
        const soloed = await renderKit({ soloed: [soloedId] });

        expect(soloed.pads).toEqual([0, 1, 2]);
        expectSameAudio(soloed.buffer, (await renderKit({})).buffer);
    });

    it("keeps the kit's reverb and delay for a soloed pad that outputs to master", async () => {
        const outputs = { 'pad-a': 'master' };
        const soloed = await renderKit({ soloed: ['pad-a'], outputs });
        const alone = await renderKit({ playing: ['pad-a'], outputs });

        expectSameAudio(soloed.buffer, alone.buffer);
        expect(peakFrom(soloed.buffer, 0.8)).toBeGreaterThan(0.001);
        expect(soloed.pads).toEqual([0]);
    });

    it("keeps a master-routed pad's reverb and delay when the kit folder is soloed", async () => {
        const soloed = await renderKit({ soloed: ['toaster'], outputs: { 'pad-b': 'master' } });
        const wetOnly = await renderKit({ outputs: { 'pad-b': 'sink' } });
        const withoutPadB = await renderKit({ playing: ['pad-a', 'pad-c'] });

        expect(soloed.pads).toEqual([0, 1, 2]);
        expectSameAudio(soloed.buffer, wetOnly.buffer);
        expect(nullTest({ a: soloed.buffer, b: withoutPadB.buffer }).residualPeakDbfs).toBeGreaterThan(-60);
    });

    it("keeps a solo-safe kit's reverb and delay while an unrelated track is soloed", async () => {
        const soloed = await renderKit({ soloed: ['sink'], soloSafe: ['toaster', 'drums'] });

        expect(soloed.pads).toEqual([0, 1, 2]);
        expect(peakFrom(soloed.buffer, 0.8)).toBeGreaterThan(0.001);
    });

    it('plays every pad when nothing is soloed', async () => {
        const unsoloed = await renderKit({});
        const alone = await renderKit({ playing: ['pad-a'] });

        expect(unsoloed.pads).toEqual([0, 1, 2]);
        expect(nullTest({ a: unsoloed.buffer, b: alone.buffer }).residualPeakDbfs).toBeGreaterThan(-40);
    });

    it('withholds direct host notes that resolve to withheld tracked or untracked pads while a pad is soloed', async () => {
        const soloed = await renderKit({ soloed: ['pad-a'], playing: [], hostPitches: [60, 61, 63] });

        expect(soloed.pads).toEqual([0]);
    });

    it('withholds a disabled sibling pad from direct host notes while a pad is soloed', async () => {
        const soloed = await renderKit({
            soloed: ['pad-a'],
            playing: [],
            hostPitches: [60, 61, 62, 63],
            disabledPads: ['pad-c'],
        });
        const padAOnly = await renderKit({
            soloed: ['pad-a'],
            playing: [],
            hostPitches: [60],
            disabledPads: ['pad-c'],
        });

        expect(soloed.pads).toEqual([0]);
        expectSameAudio(soloed.buffer, padAOnly.buffer);
    });

    it.each([
        { name: 'with no solo', soloed: [], soloSafe: [] },
        { name: 'while the kit folder is soloed', soloed: ['toaster'], soloSafe: [] },
        { name: 'while the kit folder is Solo Safe', soloed: ['sink'], soloSafe: ['toaster'] },
    ])('keeps the direct host note of a disabled pad playing $name', async ({ soloed, soloSafe }) => {
        const rendered = await renderKit({
            soloed,
            soloSafe,
            playing: [],
            hostPitches: [62],
            disabledPads: ['pad-c'],
        });

        expect(rendered.pads).toEqual([2]);
    });

    it('plays a direct host note on an untracked pad when nothing is soloed', async () => {
        const all = await renderKit({ playing: [], hostPitches: [60, 61, 63] });

        expect(all.pads).toEqual([0, 1, 3]);
    });

    it('plays every direct host pad while a Solo Safe kit folder is heard under another solo', async () => {
        const soloed = await renderKit({
            soloed: ['sink'],
            soloSafe: ['toaster'],
            playing: [],
            hostPitches: [60, 61, 63],
        });

        expect(soloed.pads).toEqual([0, 1, 3]);
    });
});
