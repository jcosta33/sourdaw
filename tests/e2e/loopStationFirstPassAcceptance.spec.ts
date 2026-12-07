import { expect, test } from './e2eTest';
import { FIXTURE_INPUT_LATENCY_SECONDS, openLoopStationWithStereoInput } from './loopStationAudioFixture';
import {
    assertPunchRecordingBackingReads,
    installPunchRecordingBackingObserver,
} from './punchRecordingBackingObserver';

import type { Page } from '@playwright/test';

type RenderBlock = { frame: number; output: Float32Array[]; input: Float32Array[] };
type Launch = { frame: number; frames: number; channels: number; offset: number };
type FinalizedTake = { frame: number; rate: number; channels: 1 | 2; frames: number; tempFile: string };
type CaptureProbe = {
    node: AudioWorkletNode;
    readFrames: () => { frame: number; count: number } | null;
    stoppedSamples: number | null;
};
type LoopWitness = {
    blocks: Map<number, RenderBlock>;
    captures: CaptureProbe[];
    launches: Launch[];
    stops: number[];
    finalized: FinalizedTake | null;
    offsetFrames: number;
    latencySeconds: { input: number; base: number; output: number; track: number };
    rate: number;
    outputFrames: () => number;
};

type WitnessWindow = Window & { __firstPassWitness?: LoopWitness };

async function attachAudioWitness(page: Page, trackId: string): Promise<void> {
    await page.evaluate(
        async ({ id, inputLatency }) => {
            const { getAudioContext, getCompensationDelay }: typeof import('../../src/modules/AudioEngine/useCases') =
                await import('/src/modules/AudioEngine/useCases/index.ts');
            const { audioEngineInternals }: { audioEngineInternals: { monitorDimNode: GainNode } } =
                await import('/src/modules/AudioEngine/repositories/createWebAudioEngine.ts');
            const clock: typeof import('../../src/modules/AudioEngine/models/RecordingRingProtocol') =
                await import('/src/modules/AudioEngine/models/RecordingRingProtocol.ts');
            const context = getAudioContext();
            const moduleUrl = URL.createObjectURL(
                new Blob(
                    [
                        `
            class LoopStationTestTap extends AudioWorkletProcessor {
                process([output, input]) {
                    this.port.postMessage({ frame: currentFrame, output, input });
                    return true;
                }
            }
            registerProcessor('loop-station-test-tap', LoopStationTestTap);
        `,
                    ],
                    { type: 'text/javascript' }
                )
            );
            try {
                await context.audioWorklet.addModule(moduleUrl);
            } finally {
                URL.revokeObjectURL(moduleUrl);
            }
            const tap = new AudioWorkletNode(context, 'loop-station-test-tap', {
                numberOfInputs: 2,
                numberOfOutputs: 1,
                outputChannelCount: [1],
                channelCount: 2,
                channelCountMode: 'explicit',
            });
            const silentPull = context.createGain();
            silentPull.gain.value = 0;
            tap.connect(silentPull).connect(context.destination);
            audioEngineInternals.monitorDimNode.connect(tap, 0, 0);
            const rate = context.sampleRate;
            const latencySeconds = {
                input: inputLatency,
                base: context.baseLatency,
                output: context.outputLatency,
                track: getCompensationDelay(id),
            };
            let frontier = 0;
            const witness: LoopWitness = {
                blocks: new Map(),
                captures: [],
                launches: [],
                stops: [],
                finalized: null,
                rate,
                latencySeconds,
                offsetFrames: Math.round(
                    (latencySeconds.input + latencySeconds.base + latencySeconds.output + latencySeconds.track) * rate
                ),
                outputFrames: () => frontier,
            };
            tap.port.onmessage = ({ data }: MessageEvent<RenderBlock>) => {
                witness.blocks.set(data.frame, data);
                frontier = data.frame + (data.output[0]?.length ?? 0);
            };
            (window as WitnessWindow).__firstPassWitness = witness;

            const OriginalWorklet = AudioWorkletNode;
            window.AudioWorkletNode = class extends OriginalWorklet {
                constructor(nodeContext: BaseAudioContext, name: string, options?: AudioWorkletNodeOptions) {
                    super(nodeContext, name, options);
                    if (name !== 'recording-processor') {
                        return;
                    }
                    const port = this.port;
                    let control: Int32Array | undefined;
                    const probe: CaptureProbe = {
                        node: this,
                        stoppedSamples: null,
                        readFrames: () => {
                            if (!control) {
                                return null;
                            }
                            const publication = clock.readRecordingPublication(control);
                            if (publication.status !== 'stable' || publication.sampleZeroContextFrame === null) {
                                return null;
                            }
                            return { frame: publication.sampleZeroContextFrame, count: publication.sampleCount };
                        },
                    };
                    witness.captures.push(probe);
                    port.addEventListener(
                        'message',
                        ({ data }: MessageEvent<{ type?: string; publishedSampleCount?: number }>) => {
                            if (data.type === 'stopped' && Number.isSafeInteger(data.publishedSampleCount)) {
                                probe.stoppedSamples = data.publishedSampleCount ?? null;
                            }
                        }
                    );
                    port.postMessage = new Proxy(port.postMessage, {
                        apply(post, receiver, args) {
                            const message = args[0] as { type?: string; sab?: unknown } | undefined;
                            if (message?.type === 'init' && message.sab instanceof SharedArrayBuffer) {
                                control = new Int32Array(message.sab, 0, clock.RECORDING_RING_CONTROL_INTS);
                            }
                            Reflect.apply(post, receiver, args);
                        },
                    });
                }
            };
            // Read the same MediaStream source as the real recorder, downstream of browser input buffering.
            MediaStreamAudioSourceNode.prototype.connect = new Proxy(AudioNode.prototype.connect, {
                apply(connect, source: MediaStreamAudioSourceNode, args) {
                    const result: unknown = Reflect.apply(connect, source, args);
                    if (witness.captures.some(({ node }) => node === args[0])) {
                        Reflect.apply(connect, source, [tap, 0, 1]);
                    }
                    return result;
                },
            });
            const OriginalWorker = window.Worker;
            window.Worker = class extends OriginalWorker {
                constructor(url: string | URL, options?: WorkerOptions) {
                    super(url, options);
                    if (!String(url).includes('recordingWorker')) {
                        return;
                    }
                    let tempFile: string | undefined;
                    this.postMessage = new Proxy(this.postMessage, {
                        apply(post, receiver, args) {
                            const message = args[0] as { type?: string; tempFile?: string } | undefined;
                            if (message?.type === 'init') {
                                tempFile = message.tempFile;
                            }
                            Reflect.apply(post, receiver, args);
                        },
                    });
                    this.addEventListener(
                        'message',
                        ({
                            data,
                        }: MessageEvent<{
                            type?: string;
                            sampleZeroContextFrame?: number;
                            sampleRate?: number;
                            frameCount?: number;
                            channelCount?: 1 | 2;
                        }>) => {
                            if (
                                data.type !== 'finalized' ||
                                data.sampleZeroContextFrame === undefined ||
                                data.sampleRate === undefined ||
                                data.frameCount === undefined ||
                                data.channelCount === undefined ||
                                tempFile === undefined
                            ) {
                                return;
                            }
                            witness.finalized = {
                                frame: data.sampleZeroContextFrame,
                                rate: data.sampleRate,
                                channels: data.channelCount,
                                frames: data.frameCount,
                                tempFile,
                            };
                        }
                    );
                }
            };
            const realStart = AudioBufferSourceNode.prototype.start;
            const realStop = AudioBufferSourceNode.prototype.stop;
            const watched = new WeakSet<AudioBufferSourceNode>();
            AudioBufferSourceNode.prototype.start = function (...args): void {
                const [when, offset] = args;
                if (this.loop && this.buffer && when !== undefined) {
                    watched.add(this);
                    witness.launches.push({
                        frame: Math.round(when * rate),
                        offset: offset ?? 0,
                        frames: this.buffer.length,
                        channels: this.buffer.numberOfChannels,
                    });
                }
                Reflect.apply(realStart, this, args);
            };
            AudioBufferSourceNode.prototype.stop = function (...args): void {
                if (watched.has(this)) {
                    witness.stops.push(Math.round(context.currentTime * rate));
                }
                Reflect.apply(realStop, this, args);
            };
        },
        { id: trackId, inputLatency: FIXTURE_INPUT_LATENCY_SECONDS }
    );
}

async function observeLoop(page: Page, launchIndex: number) {
    await expect
        .poll(() =>
            page.evaluate((index) => {
                const witness = (window as WitnessWindow).__firstPassWitness;
                const launch = witness?.launches[index];
                return !!launch && witness.outputFrames() >= launch.frame + 2 * launch.frames;
            }, launchIndex)
        )
        .toBe(true);
    return page.evaluate((index) => {
        const witness = (window as WitnessWindow).__firstPassWitness;
        const launch = witness?.launches[index];
        const finalized = witness?.finalized;
        if (!witness || !launch || !finalized) {
            throw new Error('Missing production Web Audio or terminal recorder observation');
        }
        const processor = witness.captures.at(0);
        if (!processor) {
            throw new Error('The production recording processor was not observed');
        }
        const capture = processor.readFrames();
        if (!capture || processor.stoppedSamples === null) {
            throw new Error('The recording processor did not acknowledge a final PCM frame count');
        }
        const stoppedSamples = processor.stoppedSamples;
        const expectedFrames = stoppedSamples / finalized.channels;
        const quantum = witness.blocks.values().next().value?.output[0]?.length;
        if (!quantum) {
            throw new Error('Monitor worklet rendered no output');
        }
        const samplesAt = (frame: number, side: 'output' | 'input', channel: number) => {
            const blockFrame = frame - (frame % quantum);
            const sample = witness.blocks.get(blockFrame)?.[side][channel]?.[frame - blockFrame];
            if (sample === undefined) {
                throw new Error(`Missing ${side} channel ${channel} at frame ${frame}`);
            }
            return sample;
        };
        const windowBoundaries = [32_768, 65_536].map((frame) => frame - witness.offsetFrames);
        const sampleRanges = [
            { start: 512, end: 4608 },
            ...windowBoundaries.map((frame) => ({
                start: frame - 64,
                end: Math.min(frame + 64, expectedFrames - witness.offsetFrames - 256),
            })),
        ];
        const matchingOffset = (startFrame: number, channel: number) => {
            // Fit a gain to the ordinary strip/master route. A wrong frame offset still fails on the nonperiodic content.
            const candidates = [-2, -1, 0, 1, 2].map((delta) => {
                let squares = 0;
                let product = 0;
                let heardSquares = 0;
                for (const { start, end } of sampleRanges) {
                    for (let frame = start; frame < end; frame++) {
                        const input = samplesAt(capture.frame + witness.offsetFrames + frame, 'input', channel);
                        const output = samplesAt(startFrame + frame + delta, 'output', channel);
                        squares += input * input;
                        product += input * output;
                        heardSquares += output * output;
                    }
                }
                const gain = product / squares;
                const error = Math.max(0, heardSquares - product * gain) / heardSquares;
                return { frame: startFrame + delta, gain, error };
            });
            return candidates.reduce((best, candidate) => (candidate.error < best.error ? candidate : best));
        };
        const capturedWhileSilent = [0, 1].map((channel) => {
            let peak = 0;
            for (let frame = capture.frame; frame < capture.frame + 8192; frame++) {
                peak = Math.max(peak, Math.abs(samplesAt(frame, 'output', channel)));
            }
            return peak;
        });
        return {
            finalized,
            capture,
            launch,
            rate: witness.rate,
            stoppedSamples,
            expectedFrames,
            latencySeconds: witness.latencySeconds,
            offsetFrames: witness.offsetFrames,
            sampleRanges,
            passes: [launch.frame, launch.frame + expectedFrames].map((frame) => [
                matchingOffset(frame, 0),
                matchingOffset(frame, 1),
            ]),
            capturedWhileSilent,
        };
    }, launchIndex);
}

async function observeStopSilence(page: Page) {
    const stopFrame = await page.evaluate(() => (window as WitnessWindow).__firstPassWitness?.stops.at(0));
    if (stopFrame === undefined) {
        throw new Error('The production loop source did not stop');
    }
    const start = stopFrame + 512;
    const end = start + 2048;
    await expect
        .poll(() => page.evaluate(() => (window as WitnessWindow).__firstPassWitness?.outputFrames() ?? 0), {
            message: 'The monitor rendered the complete window after Stop',
            timeout: 10_000,
        })
        .toBeGreaterThanOrEqual(end);
    const peak = await page.evaluate(
        ({ start, end }) => {
            const witness = (window as WitnessWindow).__firstPassWitness;
            if (!witness) {
                throw new Error('Missing production Web Audio observation');
            }
            let peak = 0;
            let observed = 0;
            for (const { frame, output } of witness.blocks.values()) {
                if (frame < start || frame >= end) {
                    continue;
                }
                observed += output[0]?.length ?? 0;
                for (const channel of output) {
                    for (const sample of channel) {
                        peak = Math.max(peak, Math.abs(sample));
                    }
                }
            }
            if (observed === 0) {
                throw new Error('No measured output after Stop');
            }
            return peak;
        },
        { start, end }
    );
    return { stopFrame, start, end, peak };
}

test('captures stereo input and repeats the compensated first pass at measured output frames', async ({
    page,
}, testInfo) => {
    const guardedWorkerRequests = await installPunchRecordingBackingObserver(page);
    const trackId = await openLoopStationWithStereoInput(page);
    await attachAudioWitness(page, trackId);
    const region = page.getByRole('region', { name: 'Loop station' });
    await region.getByRole('button', { name: 'Create loop slot row 1', exact: true }).first().click();
    const record = region.getByRole('button', { name: 'Record or overdub slot 1', exact: true });
    await record.click();
    await expect(region.getByText('Rec', { exact: true })).toBeVisible();
    await expect
        .poll(() =>
            page.evaluate(() => (window as WitnessWindow).__firstPassWitness?.captures[0]?.readFrames()?.count ?? 0)
        )
        .toBeGreaterThanOrEqual(2 * 65_673);
    await record.click();
    await expect(region.getByText('Play', { exact: true })).toBeVisible();
    await expect(region.getByText('1L', { exact: true })).toBeVisible();
    const first = await observeLoop(page, 0);
    expect(first.finalized).toMatchObject({ rate: first.rate, channels: 2, frame: first.capture.frame });
    expect(first.stoppedSamples).toBe(first.capture.count);
    expect(first.stoppedSamples % first.finalized.channels).toBe(0);
    expect(first.expectedFrames).toBeGreaterThanOrEqual(65_673);
    expect(first.finalized.frames).toBe(first.expectedFrames);
    expect(first.launch).toMatchObject({ frames: first.expectedFrames, channels: 2, offset: 0 });
    expect(first.capturedWhileSilent).toEqual([0, 0]);
    const backingReads = await assertPunchRecordingBackingReads(
        page,
        first.finalized.tempFile,
        first.expectedFrames,
        first.finalized.channels
    );
    expect(backingReads.reads.length).toBeGreaterThanOrEqual(3);
    expect(guardedWorkerRequests()).toBeGreaterThan(0);

    await region.getByRole('button', { name: 'Stop slot 1', exact: true }).click();
    await expect(region.getByText('Stop', { exact: true })).toBeVisible();
    const silence = await observeStopSilence(page);
    expect(silence.peak).toBe(0);
    await region.getByRole('button', { name: 'Play slot 1', exact: true }).click();
    const replay = await observeLoop(page, 1);
    await testInfo.attach('measured-browser-loop-frames', {
        body: JSON.stringify(
            { fixture: 'browser-generated stereo MediaStream at getUserMedia', first, backingReads, silence, replay },
            null,
            2
        ),
        contentType: 'application/json',
    });
    for (const run of [first, replay]) {
        expect(run.launch.frame).toBeGreaterThan(run.finalized.frame);
        expect(run.launch.offset).toBe(0);
        for (const [pass, channels] of run.passes.entries()) {
            for (const channel of channels) {
                expect(channel.frame).toBe(run.launch.frame + pass * run.expectedFrames);
                expect(channel.gain).toBeGreaterThan(0.1);
                expect(channel.error).toBeLessThan(1e-6);
            }
        }
    }
});
