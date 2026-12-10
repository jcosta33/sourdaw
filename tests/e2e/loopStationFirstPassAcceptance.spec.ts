import { expect, test } from './e2eTest';
import {
    FIXTURE_INPUT_LATENCY_SECONDS,
    openLoopStationWithStereoInput,
    type MarkerInputWindow,
} from './loopStationAudioFixture';
import { waitForLoopReplay } from './loopStationReplayObserver';
import {
    assertPunchRecordingBackingReads,
    installPunchRecordingBackingObserver,
} from './punchRecordingBackingObserver';

import type { Page } from '@playwright/test';

type RenderBlock = { frame: number; output: Float32Array[]; input: Float32Array[]; reference: Float32Array[] };
type Launch = { frame: number; frames: number; channels: number; offset: number };
type FinalizedTake = { frame: number; rate: number; channels: 1 | 2; frames: number; tempFile: string };
type CaptureProbe = {
    node: AudioWorkletNode;
    readFrames: () => { frame: number; count: number } | null;
    stoppedSamples: number | null;
};
type SharedTap = { pcm: Float32Array; stamps: Int32Array };
type ThreeBeatWitness = ReturnType<typeof import('./loopStationThreeBeatWitness').createThreeBeatWitness>;
type LoopWitness = {
    shared: SharedTap | null;
    snapshotThreeBeatTap?: (frame: number) => ReturnType<ThreeBeatWitness['snapshot']>;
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

async function attachAudioWitness(
    page: Page,
    trackId: string,
    useSharedTap: boolean | 'three-beat-evidence' = false
): Promise<void> {
    await page.evaluate(
        async ({ id, inputLatency, useSharedTap }) => {
            const { getAudioContext, getCompensationDelay }: typeof import('../../src/modules/AudioEngine/useCases') =
                await import('/src/modules/AudioEngine/useCases/index.ts');
            const { Container }: typeof import('../../src/infra/di/Container') =
                await import('/src/infra/di/Container.ts');
            const {
                AudioEngineInternalsToken,
            }: typeof import('../../src/modules/AudioEngine/repositories/createWebAudioEngine') =
                await import('/src/modules/AudioEngine/repositories/createWebAudioEngine.ts');
            const audioEngineInternals = Container.get(AudioEngineInternalsToken);
            const clock: typeof import('../../src/modules/AudioEngine/models/RecordingRingProtocol') =
                await import('/src/modules/AudioEngine/models/RecordingRingProtocol.ts');
            const context = getAudioContext();
            const capacity = 2 ** 20;
            let threeBeat: ThreeBeatWitness | null = null;
            if (useSharedTap === 'three-beat-evidence') {
                const modulePath = '/tests/e2e/loopStationThreeBeatWitness.ts';
                const { createThreeBeatWitness }: typeof import('./loopStationThreeBeatWitness') = await import(
                    modulePath
                );
                threeBeat = createThreeBeatWitness(capacity);
            }
            let shared: SharedTap | null = null;
            if (useSharedTap) {
                shared = {
                    pcm: new Float32Array(new SharedArrayBuffer(capacity * 6 * Float32Array.BYTES_PER_ELEMENT)),
                    stamps: new Int32Array(new SharedArrayBuffer((capacity + 1) * Int32Array.BYTES_PER_ELEMENT)),
                };
            }
            const moduleUrl = URL.createObjectURL(
                new Blob(
                    [
                        `
            class LoopStationTestTap extends AudioWorkletProcessor {
                constructor({ processorOptions }) {
                    super();
                    this.shared = processorOptions.shared;
                    this.callbacks = processorOptions.callbacks
                        ? new LoopStationTapCallbacks(processorOptions.callbacks)
                        : null;
                }
                process(inputs, [[silence]]) {
                    if (!this.shared) {
                        const [output, input, reference] = inputs;
                        this.port.postMessage({ frame: currentFrame, output, input, reference });
                        return true;
                    }
                    const { pcm, stamps } = this.shared;
                    const capacity = stamps.length - 1;
                    if (this.callbacks) {
                        this.callbacks.begin(inputs, silence.length, Atomics.load(stamps, 0));
                    }
                    for (let i = 0; i < silence.length; i++) {
                        const frame = currentFrame + i;
                        const slot = frame % capacity;
                        for (let side = 0; side < 3; side++) {
                            pcm[slot * 6 + side * 2] = inputs[side]?.[0]?.[i] ?? 0;
                            pcm[slot * 6 + side * 2 + 1] = inputs[side]?.[1]?.[i] ?? 0;
                        }
                        stamps[slot + 1] = frame + 1;
                    }
                    const frontier = currentFrame + silence.length;
                    Atomics.store(stamps, 0, frontier);
                    this.callbacks?.complete(frontier);
                    return true;
                }
            }
            registerProcessor('loop-station-test-tap', LoopStationTestTap);
        `,
                        threeBeat?.workletSource ?? '',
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
                numberOfInputs: 3,
                numberOfOutputs: 1,
                outputChannelCount: [1],
                channelCount: 2,
                channelCountMode: 'explicit',
                processorOptions: { shared, callbacks: threeBeat?.primaryCallbacks },
            });
            const silentPull = context.createGain();
            silentPull.gain.value = 0;
            tap.connect(silentPull).connect(context.destination);
            audioEngineInternals.monitorDimNode.connect(tap, 0, 0);
            (window as MarkerInputWindow).__loopStationMarkerInput?.signal.connect(tap, 0, 2);
            threeBeat?.connectMirror(context, audioEngineInternals.monitorDimNode);
            const rate = context.sampleRate;
            const latencySeconds = {
                input: inputLatency,
                base: context.baseLatency,
                output: context.outputLatency,
                track: getCompensationDelay(id),
            };
            let frontier = 0;
            const witness: LoopWitness = {
                shared,
                snapshotThreeBeatTap: shared && threeBeat ? threeBeat.snapshot.bind(null, shared) : undefined,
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
                outputFrames: () => (shared ? Atomics.load(shared.stamps, 0) : frontier),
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
        { id: trackId, inputLatency: FIXTURE_INPUT_LATENCY_SECONDS, useSharedTap }
    );
}

async function observeLoop(page: Page, launchIndex: number) {
    await waitForLoopReplay(page, launchIndex);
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
    await region.getByRole('button', { name: 'Finish slot 1', exact: true }).click();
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

test('queues a three-beat first pass, then plays its exact compensated stereo interval', async ({ page }, testInfo) => {
    const trackId = await openLoopStationWithStereoInput(page, { markers: true });
    await attachAudioWitness(page, trackId, 'three-beat-evidence');
    await page.evaluate(async () => {
        const { executeAppAction }: typeof import('../../src/modules/Command/useCases') =
            await import('/src/modules/Command/useCases/index.ts');
        await executeAppAction({ type: 'setTimeSignature', payload: { numerator: 3, denominator: 4 } });
        await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } });
    });

    const region = page.getByRole('region', { name: 'Loop station' });
    const record = region.getByRole('button', { name: 'Record or overdub slot 1', exact: true });
    await region.getByRole('button', { name: 'Create loop slot row 1', exact: true }).first().click();
    await page.getByTestId('transport-play').click();
    const readAnchor = () =>
        page.evaluate(async () => {
            const { playheadClockRef }: typeof import('../../src/modules/Transport/stores') =
                await import('/src/modules/Transport/stores/index.ts');
            return { beat: playheadClockRef.beat, seconds: playheadClockRef.audioTimeSeconds };
        });
    await expect.poll(async () => (await readAnchor()).beat).toBeGreaterThan(0.2);
    const expected = await page.evaluate(async () => {
        const { getAudioContext }: typeof import('../../src/modules/AudioEngine/useCases') =
            await import('/src/modules/AudioEngine/useCases/index.ts');
        const { playheadClockRef }: typeof import('../../src/modules/Transport/stores') =
            await import('/src/modules/Transport/stores/index.ts');
        const fixture = (window as MarkerInputWindow).__loopStationMarkerInput;
        if (!fixture) {
            throw new Error('The independent stereo marker generator is unavailable');
        }
        const { sampleRate: rate } = getAudioContext();
        // The programme starts at song beat zero. With 60 BPM and a 3/4 meter,
        // its independently observed browser scheduler anchor places every bar.
        const anchor = playheadClockRef.audioTimeSeconds - playheadClockRef.beat;
        const startBeat = (Math.floor(playheadClockRef.beat / 3) + 1) * 3;
        const start = Math.round((anchor + startBeat) * rate);
        const period = 3 * rate;
        const end = start + period;
        const markers = [
            { frame: start - Math.round(0.45 * rate), left: 0.35, right: 0.11 },
            { frame: start + Math.round(0.3 * rate), left: 0.42, right: -0.21 },
            { frame: end - Math.round(0.45 * rate), left: -0.28, right: 0.42 },
            { frame: end + Math.round(0.25 * rate), left: -0.39, right: -0.25 },
        ];
        fixture.schedule(markers);
        return { start, end, startBeat, period, rate, markers };
    });

    await record.click();
    await expect(region.getByText('Record queued', { exact: true })).toBeVisible();
    await expect(region.getByRole('button', { name: 'Play slot 1', exact: true })).toBeDisabled();
    await expect(region.getByText('Rec', { exact: true })).toBeVisible();
    await expect.poll(async () => (await readAnchor()).beat).toBeGreaterThan(expected.startBeat + 0.8);
    expect((await readAnchor()).beat).toBeLessThan(expected.startBeat + 3);
    await region.getByRole('button', { name: 'Finish slot 1', exact: true }).click();
    await expect(region.getByText('Finish queued', { exact: true })).toBeVisible();
    await expect(region.getByText('Ready', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => (window as WitnessWindow).__firstPassWitness?.launches.length)).toBe(0);

    await region.getByRole('button', { name: 'Play slot 1', exact: true }).click();
    await expect(region.getByText('Play', { exact: true })).toBeVisible();
    await expect
        .poll(
            () =>
                page.evaluate((period) => {
                    const witness = (window as WitnessWindow).__firstPassWitness;
                    const first = witness?.launches[0];
                    return !!first && witness.outputFrames() >= first.frame + 2 * period;
                }, expected.period),
            { timeout: 12_000 }
        )
        .toBe(true);

    const observation = await page.evaluate(({ start, end, period, rate }) => {
        const witness = (window as WitnessWindow).__firstPassWitness;
        const launch = witness?.launches[0];
        const capture = witness?.captures[0];
        const tap = witness?.shared;
        const snapshot = witness?.snapshotThreeBeatTap;
        if (!witness || !launch || !capture || !witness.finalized || !tap || !snapshot) {
            throw new Error('Missing production recording or playback observations');
        }
        const { pcm, stamps } = tap;
        const frontier = Atomics.load(stamps, 0);
        const capacity = stamps.length - 1;

        class MissingStamp extends Error {
            constructor(
                readonly frame: number,
                readonly stamp: number | undefined,
                readonly channel: 0 | 2 | 4,
                readonly from: number,
                readonly until: number
            ) {
                super(`The output witness did not observe frame ${frame}`);
            }
        }

        function scan(channel: 0 | 2 | 4, from: number, until: number) {
            if (until > frontier || from < frontier - capacity) {
                throw new Error(`Requested [${from}, ${until}) outside the observed window ending at ${frontier}`);
            }
            const spans: { from: number; until: number; left: number; right: number }[] = [];
            let span: (typeof spans)[number] | undefined;
            for (let frame = from; frame < until; frame++) {
                const slot = frame % capacity;
                const stamp = stamps[slot + 1];
                if (stamp !== frame + 1) {
                    throw new MissingStamp(frame, stamp, channel, from, until);
                }
                const offset = slot * 6 + channel;
                const left = pcm.at(offset);
                const right = pcm.at(offset + 1);
                if (left === undefined || right === undefined) {
                    throw new Error(`The output witness did not observe both channels at frame ${frame}`);
                }
                if (Math.abs(left) < 0.001 && Math.abs(right) < 0.001) {
                    span = undefined;
                    continue;
                }
                if (span?.until !== frame) {
                    span = { from: frame, until: frame, left, right };
                    spans.push(span);
                }
                span.until = frame + 1;
            }
            return spans;
        }

        try {
            return {
                measured: {
                    launch,
                    finalized: witness.finalized,
                    actual: capture.readFrames(),
                    stoppedSamples: capture.stoppedSamples,
                    offset: witness.offsetFrames,
                    reference: scan(4, start - rate, end + rate),
                    input: scan(2, start - rate, end),
                    output: scan(0, launch.frame, launch.frame + 2 * period),
                },
            };
        } catch (error) {
            if (!(error instanceof MissingStamp)) {
                throw error;
            }
            const { frame, stamp, channel, from, until, message } = error;
            const taps = snapshot(frame);
            const actual = capture.readFrames();
            const { tempFile: _, ...finalized } = witness.finalized;
            const path = { 0: 'monitor', 2: 'recorder-inlet', 4: 'stimulus-reference' };
            return {
                gap: {
                    message,
                    scan: { path: path[channel], channelOffset: channel, from, until, frontier, capacity },
                    frame,
                    expectedStamp: frame + 1,
                    actualStamp: stamp ?? null,
                    expected: { start, end, period, rate },
                    actual,
                    actualEnd: actual && actual.frame + actual.count / finalized.channels,
                    stoppedSamples: capture.stoppedSamples,
                    finalized,
                    launch,
                    offset: witness.offsetFrames,
                    ...taps,
                },
            };
        }
    }, expected);

    if (observation.gap) {
        const { gap } = observation;
        try {
            await testInfo.attach('three-beat-stamp-gap', {
                body: JSON.stringify(gap, null, 2),
                contentType: 'application/json',
            });
        } catch (error) {
            throw new Error(gap.message, { cause: error });
        }
        throw new Error(gap.message);
    }
    const { measured } = observation;
    await testInfo.attach('measured-quantized-loop-frames', {
        body: JSON.stringify({ expected, measured }, null, 2),
        contentType: 'application/json',
    });
    expect(
        measured.reference.map(({ from, until, left, right }) => ({
            frame: from,
            frames: until - from,
            left: Math.round(left * 100) / 100,
            right: Math.round(right * 100) / 100,
        }))
    ).toEqual(expected.markers.map((marker) => ({ ...marker, frames: 2048 })));
    expect(measured.actual).toEqual({ frame: expected.start, count: 2 * expected.period });
    expect(measured.stoppedSamples).toBe(2 * expected.period);
    expect(measured.finalized).toMatchObject({
        frame: expected.start,
        frames: expected.period,
        rate: expected.rate,
        channels: 2,
    });
    expect(measured.launch).toMatchObject({ frames: expected.period, channels: 2, offset: 0 });

    expect(measured.input).toHaveLength(3);
    const before = measured.input.at(0);
    const insideStart = measured.input.at(1);
    const insideEnd = measured.input.at(2);
    if (!before || !insideStart || !insideEnd) {
        throw new Error('Missing independently generated stereo PCM before and inside the capture interval');
    }
    expect(before.until).toBeLessThan(expected.start);
    expect(insideStart.from).toBeGreaterThan(expected.start + measured.offset);
    expect(insideEnd.until).toBeLessThan(expected.end);
    expect(measured.output).toHaveLength(4);
    for (const [index, heard] of measured.output.entries()) {
        const pass = Math.floor(index / 2);
        const input = index % 2 === 0 ? insideStart : insideEnd;
        const inputFrameInLoop = input.from - expected.start - measured.offset;
        expect(heard.from).toBe(measured.launch.frame + pass * expected.period + inputFrameInLoop);
        expect(heard.until - heard.from).toBe(input.until - input.from);
        expect(Math.sign(heard.left)).toBe(Math.sign(input.left));
        expect(Math.sign(heard.right)).toBe(Math.sign(input.right));
        expect(heard.left / heard.right).toBeCloseTo(input.left / input.right, 3);
    }
    for (const index of [0, 1]) {
        const first = measured.output.at(index);
        const repeat = measured.output.at(index + 2);
        if (!first || !repeat) {
            throw new Error(`Missing output marker ${index + 1} in one of the loop passes`);
        }
        expect(repeat.from - first.from).toBe(expected.period);
    }
});
