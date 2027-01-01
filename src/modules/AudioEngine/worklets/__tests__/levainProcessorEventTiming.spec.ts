import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { installWorkletGlobals, makeChannels } from '../../testing/wasmViewGrowthHarness';

import { type Deliver, stageAndCommitBank, WIDE_ZONE } from './levainZoneTableHarness';

import type { LevainInstance } from '../../wasm/daw_dsp.js';

type LevainProcessorLike = {
    port: { onmessage: ((event: { data: unknown }) => void) | null; postMessage: ReturnType<typeof vi.fn> };
    _instance: LevainInstance | null;
    _memory: WebAssembly.Memory | null;
    process: (inputs: Float32Array[][], outputs: Float32Array[][]) => boolean;
};

type PortMessage = Parameters<Deliver>[0];

type DspSpan = { frames: number; apply?: (engine: LevainInstance) => void };

const QUANTUM = 128;
const RENDER_FRAMES = 3 * QUANTUM;
const SAMPLE_RATE = 48_000;
const SAMPLE_FRAMES = 2_048;
const NOTE = 60;
const VELOCITY = 100;
const MEMBER_CHANNEL = 3;
const LOAD_TOKEN = 1;
const ONSET_THRESHOLD = 1e-6;
const wasmModule = new WebAssembly.Module(readFileSync(resolve('public/wasm/daw-dsp/daw_dsp_bg.wasm')));

function loadNeutralBank(send: Deliver, layered: boolean, sampleFrames = SAMPLE_FRAMES): void {
    send({ type: 'beginSampleBank', bankKey: 'event-timing', instrumentId: 'marimba', loadToken: LOAD_TOKEN });
    let zones = [WIDE_ZONE];
    if (layered) {
        zones = [
            { ...WIDE_ZONE, hiVel: 63 },
            { ...WIDE_ZONE, zoneId: 1, loVel: 64 },
        ];
    }
    for (const zone of zones) {
        const sampleId = zone.zoneId;
        send({
            type: 'beginSample',
            loadToken: LOAD_TOKEN,
            sampleId,
            frameCount: sampleFrames,
            channels: 1,
            sampleRate: SAMPLE_RATE,
        });
        send({
            type: 'sampleChunk',
            loadToken: LOAD_TOKEN,
            sampleId,
            floatOffset: 0,
            data: Float32Array.from(
                { length: sampleFrames },
                (_, frame) => Math.cos(frame * (sampleId === 0 ? 0.05 : 0.17)) * 0.5
            ),
        });
        send({ type: 'sealSample', loadToken: LOAD_TOKEN, sampleId });
        send({
            type: 'zoneDescriptorChunk',
            loadToken: LOAD_TOKEN,
            start: zone.zoneId,
            descriptors: [
                {
                    ...zone,
                    sampleId,
                    rootNote: NOTE,
                    rrPos: 0,
                    rrLen: 1,
                    loopMode: 'none',
                    loopStart: 0,
                    loopEnd: sampleFrames,
                    loopCrossfade: 0,
                    gainDb: 0,
                    attack: 0.005,
                    decay: 0.1,
                    sustain: 1,
                    release: 0.005,
                },
            ],
        });
    }
    stageAndCommitBank(send, wasmModule, LOAD_TOKEN, {
        zones,
        numArticulations: 1,
        numMics: 1,
    });
    for (const name of ['humanize', 'ensembleTiming', 'legatoEnabled']) {
        send({ type: 'param', name, value: 0 });
    }
}

async function loadProcessor(
    layered = false,
    sampleFrames = SAMPLE_FRAMES
): Promise<{ processor: LevainProcessorLike; send: Deliver }> {
    vi.resetModules();
    const { registry } = installWorkletGlobals<LevainProcessorLike>();
    await import('../levainProcessor');
    const Processor = registry.get('levain-processor');
    if (!Processor) {
        throw new TypeError('Expected levain-processor registration');
    }
    const processor = new Processor({ processorOptions: { wasmModule } });
    const receive = processor.port.onmessage;
    if (!receive) {
        throw new TypeError('Expected a Levain port handler');
    }
    const send: Deliver = (data) => receive({ data });
    send({ type: 'init' });
    loadNeutralBank(send, layered, sampleFrames);
    expect(processor.port.postMessage).toHaveBeenCalledWith({ type: 'sampleBankLoaded', loadToken: LOAD_TOKEN });
    return { processor, send };
}

async function renderWorklet(
    events: PortMessage[],
    observedFrames = [0, QUANTUM, 2 * QUANTUM]
): Promise<Float32Array[]> {
    const { processor, send } = await loadProcessor();
    for (const event of events) {
        send(event);
    }
    const pcm = makeChannels(2, observedFrames.length * QUANTUM);
    const output = makeChannels(2, QUANTUM);
    for (const [quantum, observedFrame] of observedFrames.entries()) {
        vi.stubGlobal('currentFrame', observedFrame);
        expect(processor.process([], [output])).toBe(true);
        for (let channel = 0; channel < pcm.length; channel++) {
            pcm[channel]!.set(output[channel]!, quantum * QUANTUM);
        }
    }
    expect(processor.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(processor.port.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'sampleBankError' }));
    return pcm;
}

function noteOn(sampleFrame: number): PortMessage {
    return { type: 'noteOn', note: NOTE, velocity: VELOCITY, channel: MEMBER_CHANNEL, sampleFrame };
}

function noteOff(sampleFrame: number): PortMessage {
    return { type: 'noteOff', note: NOTE, channel: MEMBER_CHANNEL, sampleFrame };
}

function startVoice(engine: LevainInstance): void {
    engine.note_on_with_channel(NOTE, VELOCITY, MEMBER_CHANNEL);
}

function releaseVoice(engine: LevainInstance): void {
    engine.note_off_on_channel(NOTE, MEMBER_CHANNEL);
}

// Use the same installed bank, but drive the shipped DSP directly and compose its
// returned stereo prefixes at the reference frames without the worklet's event queue.
async function renderDsp(spans: DspSpan[], { segmented = false, layered = false } = {}): Promise<Float32Array[]> {
    const { processor } = await loadProcessor(layered);
    const { _instance: engine, _memory: memory } = processor;
    if (!engine || !memory) {
        throw new TypeError('Expected an initialized Levain engine and WASM memory');
    }
    const renderFrames = spans.reduce((total, span) => total + span.frames, 0);
    expect(renderFrames % QUANTUM).toBe(0);
    const pcm = makeChannels(2, renderFrames);
    const quantumBegins: boolean[] = [];
    let offset = 0;
    for (const { frames, apply } of spans) {
        if (segmented && offset % QUANTUM === 0) {
            quantumBegins.push(engine.begin_render_quantum(QUANTUM));
        }
        apply?.(engine);
        const left = segmented ? engine.process_render_span(frames) : engine.process(frames);
        expect(left).not.toBe(0);
        const right = engine.get_right_ptr();
        pcm[0]!.set(new Float32Array(memory.buffer, left, frames), offset);
        pcm[1]!.set(new Float32Array(memory.buffer, right, frames), offset);
        offset += frames;
    }
    const expectedQuantumBegins = segmented ? renderFrames / QUANTUM : 0;
    expect(quantumBegins).toEqual(Array.from({ length: expectedQuantumBegins }, () => true));
    return pcm;
}

async function renderCc11Change(firstQuantum: number[], segmented = false): Promise<Float32Array[]> {
    const [first, ...rest] = firstQuantum;
    if (first === undefined) {
        throw new TypeError('Expected at least one span in the first quantum');
    }
    return renderDsp(
        [
            {
                frames: first,
                apply: (engine) => {
                    startVoice(engine);
                    engine.handle_cc(11, 0);
                },
            },
            ...rest.map((frames) => ({ frames })),
            { frames: QUANTUM },
            { frames: QUANTUM },
        ],
        { segmented }
    );
}

function stereoCc11Summary(pcm: Float32Array[]) {
    return pcm.map((channel) => {
        const window = channel.subarray(112, QUANTUM);
        const meanSquare = window.reduce((sum, sample) => sum + sample * sample, 0) / window.length;
        return { sample127: channel[127]!, rms112To127: Math.sqrt(meanSquare) };
    });
}

function firstStereoDifferences(reference: Float32Array[], actual: Float32Array[]): number[] {
    return reference.map((channel, side) => channel.findIndex((sample, frame) => sample !== actual[side]![frame]));
}

function stereoOnsets(pcm: Float32Array[]): number[] {
    return pcm.map((channel) => channel.findIndex((sample) => Math.abs(sample) > ONSET_THRESHOLD));
}

afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
});

describe('shipped LevainProcessor event timing', () => {
    it('renders silence without a note and sounding stereo PCM from a frame-zero note', async () => {
        expect(await renderWorklet([])).toEqual(makeChannels(2, RENDER_FRAMES));
        expect(stereoOnsets(await renderWorklet([noteOn(0)]))).toEqual([0, 0]);
    });

    it.each([1, 64, 127, 128])('renders the stereo attack starting at the scheduled frame %i', async (offset) => {
        const reference = await renderWorklet([noteOn(0)]);
        const pcm = await renderWorklet([noteOn(offset)]);

        expect(stereoOnsets(pcm)).toEqual([offset, offset]);
        for (let channel = 0; channel < pcm.length; channel++) {
            const expected = new Float32Array(RENDER_FRAMES);
            expected.set(reference[channel]!.subarray(0, RENDER_FRAMES - offset), offset);
            expect(pcm[channel]).toEqual(expected);
        }
    });

    it('starts and releases both channels on their scheduled samples through a stale frame', async () => {
        const attackFrame = 149;
        const releaseFrame = 200;
        const beforeRelease: DspSpan[] = [
            { frames: QUANTUM },
            { frames: attackFrame - QUANTUM },
            { frames: releaseFrame - attackFrame, apply: startVoice },
        ];
        const remainder = 2 * QUANTUM - releaseFrame;
        const expected = await renderDsp(
            [...beforeRelease, { frames: remainder, apply: releaseVoice }, { frames: QUANTUM }],
            { segmented: true }
        );
        const held = await renderDsp([...beforeRelease, { frames: remainder }, { frames: QUANTUM }], {
            segmented: true,
        });
        const actual = await renderWorklet([noteOn(attackFrame), noteOff(releaseFrame)], [0, 0, 2 * QUANTUM]);

        expect(stereoOnsets(actual)).toEqual([attackFrame, attackFrame]);
        expect(firstStereoDifferences(held, actual)).toEqual([releaseFrame, releaseFrame]);
        expect(actual).toEqual(expected);
    });

    it('renders a neutral held note continuously across variable DSP spans', async () => {
        const pcm = await renderDsp(
            [
                { frames: 1, apply: startVoice },
                { frames: 63 },
                { frames: 63 },
                { frames: 1 },
                { frames: QUANTUM },
                { frames: QUANTUM },
            ],
            { segmented: true }
        );

        expect(stereoOnsets(pcm)).toEqual([0, 0]);
        expect(pcm).toEqual(await renderWorklet([noteOn(0)]));
    });

    it('keeps the shipped whole-quantum stereo response to a CC11 change', async () => {
        // Refreshed for #8746. One 128-frame quantum at the declared 0.02 s
        // time constant moves the CC11 smoother by 1 - e^-128/960 of the
        // step; the old baseline encoded the per-sample alpha applied once
        // per quantum, 128× too slow.
        const pcm = await renderCc11Change([QUANTUM]);
        const baseline = {
            sample127: expect.closeTo(0.08166950941085815, 7),
            rms112To127: expect.closeTo(0.07215258077046706, 7),
        };

        expect(stereoOnsets(pcm)).toEqual([0, 0]);
        expect(stereoCc11Summary(pcm)).toEqual([baseline, baseline]);
    });

    it.each([
        { name: 'sparse', spans: [1, 63, 63, 1] },
        { name: 'dense', spans: Array.from({ length: QUANTUM }, () => 1) },
    ])('keeps CC11 stereo timing and gain with $name render spans', async ({ spans }) => {
        const whole = await renderCc11Change([QUANTUM]);
        const split = await renderCc11Change(spans, true);
        const expected = stereoCc11Summary(whole).map(({ sample127, rms112To127 }) => ({
            sample127: expect.closeTo(sample127, 7),
            rms112To127: expect.closeTo(rms112To127, 7),
        }));

        expect(stereoOnsets(split)).toEqual(stereoOnsets(whole));
        expect(stereoCc11Summary(split)).toEqual(expected);
        expect(firstStereoDifferences(whole, split)).toEqual([-1, -1]);
    });

    it('starts an actual CC11 change at its frame without an extra step on an identical repeat', async () => {
        const cc11 = (sampleFrame: number): PortMessage => ({ type: 'cc', cc: 11, value: 0, sampleFrame });
        const held = await renderWorklet([noteOn(0)]);
        const moved = await renderWorklet([noteOn(0), cc11(71)]);

        expect(firstStereoDifferences(held, moved)).toEqual([71, 71]);
        expect(await renderWorklet([noteOn(0), cc11(71), cc11(107)])).toEqual(moved);
    });

    it('keeps the CC1 response of a sounding adjacent velocity layer across spans', async () => {
        const render = (value: number, firstQuantum: number[], segmented: boolean) =>
            renderDsp(
                [
                    {
                        frames: firstQuantum[0]!,
                        apply: (engine) => {
                            engine.note_on_with_channel(NOTE, 32, MEMBER_CHANNEL);
                            engine.handle_cc(1, value);
                        },
                    },
                    ...firstQuantum.slice(1).map((frames) => ({ frames })),
                    { frames: QUANTUM },
                    { frames: QUANTUM },
                ],
                { segmented, layered: true }
            );
        const stock = await render(0, [QUANTUM], false);
        const opposite = await render(127, [QUANTUM], false);
        const split = await render(0, [1, 63, 63, 1], true);

        expect(stereoOnsets(stock)).toEqual([0, 0]);
        // Both layer samples start at the same 0.5 value, so under the
        // equal-power pair law the swapped weights give the same first frame;
        // the CC1 response shows from the next frame on.
        expect(firstStereoDifferences(stock, opposite)).toEqual([1, 1]);
        expect(firstStereoDifferences(stock, split)).toEqual([-1, -1]);
    });

    it('keeps held vibrato identical across render spans with no LFO change', async () => {
        const prepare = (value: number) => (engine: LevainInstance) => {
            engine.set_param('expression_vibrato_onset_delay', 0);
            engine.handle_cc(2, value);
            startVoice(engine);
        };
        const stock = await renderDsp([{ frames: QUANTUM, apply: prepare(127) }, { frames: QUANTUM }]);
        const plain = await renderDsp([{ frames: QUANTUM, apply: prepare(0) }, { frames: QUANTUM }]);
        const split = await renderDsp(
            [
                { frames: 1, apply: prepare(127) },
                { frames: 63 },
                { frames: 63 },
                { frames: 1 },
                { frames: 17 },
                { frames: QUANTUM - 17 },
            ],
            { segmented: true }
        );

        for (const frame of firstStereoDifferences(stock, plain)) {
            expect(frame).toBeGreaterThan(0);
            expect(frame).toBeLessThan(QUANTUM);
        }
        expect(firstStereoDifferences(stock, split)).toEqual([-1, -1]);
    });

    it('keeps a previously staggered sustain release at the same quantum head', async () => {
        const schedule = (includeSecondRelease: boolean): DspSpan[] => [
            {
                frames: QUANTUM,
                apply: (engine) => {
                    startVoice(engine);
                    engine.note_on_with_channel(NOTE + 7, VELOCITY, MEMBER_CHANNEL);
                    engine.handle_cc(64, 127);
                },
            },
            {
                frames: QUANTUM,
                apply: (engine) => {
                    releaseVoice(engine);
                    if (includeSecondRelease) {
                        engine.note_off_on_channel(NOTE + 7, MEMBER_CHANNEL);
                    }
                },
            },
            { frames: QUANTUM, apply: (engine) => engine.handle_cc(64, 0) },
            { frames: QUANTUM },
            { frames: QUANTUM },
            { frames: QUANTUM },
            { frames: QUANTUM },
        ];
        const releaseQuantumStart = 7 * QUANTUM;
        const stock = await renderDsp([...schedule(true), { frames: QUANTUM }, { frames: QUANTUM }]);
        const held = await renderDsp([...schedule(false), { frames: QUANTUM }, { frames: QUANTUM }]);
        const split = await renderDsp(
            [...schedule(true), { frames: 1 }, { frames: 63 }, { frames: 64 }, { frames: QUANTUM }],
            { segmented: true }
        );

        expect(firstStereoDifferences(stock, held)).toEqual([releaseQuantumStart, releaseQuantumStart]);
        expect(firstStereoDifferences(stock, split)).toEqual([-1, -1]);
    });

    it.each(['pedal-up-before-stop', 'pedal-up-after-replay'] as const)(
        'keeps the replay sounding past the old sustain deadline and releases on note-off: %s',
        async (order) => {
            async function measure(
                release: boolean,
                clean = false
            ): Promise<{ held: number[]; early: number[]; tail: number[] }> {
                const { processor, send } = await loadProcessor(false, 8192);
                const output = makeChannels(2, QUANTUM);
                let frame = 0;
                const block = (): number[] => {
                    vi.stubGlobal('currentFrame', frame);
                    expect(processor.process([], [output])).toBe(true);
                    frame += QUANTUM;
                    return output.map((channel) => {
                        const meanSquare = channel.reduce((sum, value) => sum + value * value, 0) / QUANTUM;
                        return Math.sqrt(meanSquare);
                    });
                };
                const cc = (value: number): void => send({ type: 'cc', cc: 64, value, sampleFrame: frame });
                vi.stubGlobal('currentFrame', frame);
                if (!clean) {
                    cc(127);
                    send({ ...noteOn(frame), note: NOTE - 2 });
                    send(noteOn(frame));
                    block();
                    send({ ...noteOff(frame), note: NOTE - 2 });
                    send(noteOff(frame));
                    block();
                    if (order === 'pedal-up-before-stop') {
                        cc(0);
                        block();
                    }
                    send({ type: 'allNotesOff' });
                }
                send(noteOn(frame));
                block();
                if (!clean && order === 'pedal-up-after-replay') {
                    cc(0);
                }
                for (let i = 0; i < 23; i++) {
                    block();
                }
                const held = block();
                if (release) {
                    send(noteOff(frame));
                }
                for (let i = 0; i < 4; i++) {
                    block();
                }
                const early = block();
                for (let i = 0; i < 19; i++) {
                    block();
                }
                return { held, early, tail: block() };
            }

            const released = await measure(true);
            const control = await measure(false);
            const clean = await measure(false, true);
            for (let channel = 0; channel < 2; channel++) {
                expect(clean.held[channel]!).toBeGreaterThan(0.01);
                expect(released.held[channel]!).toBeGreaterThan(clean.held[channel]! * 0.75);
                expect(control.held[channel]!).toBeGreaterThan(clean.held[channel]! * 0.75);
                expect(released.early[channel]!).toBeGreaterThan(control.early[channel]! * 0.2);
                expect(released.early[channel]!).toBeLessThan(control.early[channel]! * 0.8);
                expect(control.tail[channel]!).toBeGreaterThan(0.01);
                expect(released.tail[channel]!).toBeLessThan(control.tail[channel]! * 0.3);
            }
        }
    );

    it('applies both releases at their own frames, including the final queued event', async () => {
        const firstReleaseFrame = 42;
        const retriggerFrame = 69;
        const finalReleaseFrame = 2 * QUANTUM + 15;
        const beforeFinalRelease: DspSpan[] = [
            { frames: firstReleaseFrame, apply: startVoice },
            { frames: retriggerFrame - firstReleaseFrame, apply: releaseVoice },
            { frames: QUANTUM - retriggerFrame, apply: startVoice },
            { frames: QUANTUM },
            { frames: finalReleaseFrame - 2 * QUANTUM },
        ];
        const expected = await renderDsp([
            ...beforeFinalRelease,
            { frames: RENDER_FRAMES - finalReleaseFrame, apply: releaseVoice },
        ]);
        const noFinalRelease = await renderDsp([...beforeFinalRelease, { frames: RENDER_FRAMES - finalReleaseFrame }]);
        const pcm = await renderWorklet([
            noteOff(finalReleaseFrame),
            noteOn(retriggerFrame),
            noteOn(0),
            noteOff(firstReleaseFrame),
        ]);

        expect(firstStereoDifferences(expected, noFinalRelease)).toEqual([finalReleaseFrame, finalReleaseFrame]);
        expect(firstStereoDifferences(expected, await renderWorklet([noteOn(0)]))).toEqual([
            firstReleaseFrame,
            firstReleaseFrame,
        ]);
        expect(firstStereoDifferences(expected, pcm)).toEqual([-1, -1]);
    });

    it('applies same-frame CC and MPE changes in arrival order after the earlier samples', async () => {
        const frame = 71;
        const cc7 = (value: number): PortMessage => ({ type: 'cc', cc: 7, value, sampleFrame: frame });
        const expression = (bendSemitones: number): PortMessage => ({
            type: 'noteExpression',
            note: NOTE,
            channel: MEMBER_CHANNEL,
            bendSemitones,
            pressure: 0,
            slide: 0,
            sampleFrame: frame,
        });
        const reference = (volume: number, bend: number) =>
            renderDsp([
                { frames: frame, apply: startVoice },
                {
                    frames: QUANTUM - frame,
                    apply: (engine) => {
                        engine.handle_cc(7, volume);
                        engine.note_expression(NOTE, MEMBER_CHANNEL, bend, 0, 0);
                    },
                },
                { frames: QUANTUM },
                { frames: QUANTUM },
            ]);
        const expected = await reference(69, 7);
        const pcm = await renderWorklet([noteOn(0), cc7(20), expression(-4), cc7(69), expression(7)]);

        expect(firstStereoDifferences(expected, await reference(20, 7))).toEqual([frame, frame]);
        for (const difference of firstStereoDifferences(expected, await reference(69, -4))) {
            expect(difference).toBeGreaterThanOrEqual(frame);
            expect(difference).toBeLessThan(QUANTUM);
        }
        expect(firstStereoDifferences(expected, pcm)).toEqual([-1, -1]);
    });
});
