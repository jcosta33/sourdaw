import { expect, test } from './e2eTest';
import {
    FIXTURE_INPUT_LATENCY_SECONDS,
    LOOP_TRACK_NAME,
    openLoopStationWithStereoInput,
    type FixtureMarker,
    type MarkerInputWindow,
} from './loopStationAudioFixture';
import {
    readLoopReplay,
    waitForLoopReplay,
    type Launch,
    type LoopReplayWitness,
    type RenderBlock,
} from './loopStationReplayObserver';
import {
    assertPunchRecordingBackingReads,
    installPunchRecordingBackingObserver,
} from './punchRecordingBackingObserver';

import type { Page } from '@playwright/test';

type RecordingPublicationSnapshot = {
    sequenceBefore: number | null;
    sequenceAfter: number | null;
    countLow: number | null;
    countHigh: number | null;
    frameLow: number | null;
    frameHigh: number | null;
    framePresent: number | null;
    correctedQuanta: number | null;
    sampleCount: number | null;
};

type RecordingReadDiagnostic = { snapshot: RecordingPublicationSnapshot | null; predicate: string | null };

type RecordingAcquireDiagnostic = {
    stage: 'preflight' | 'before-copy' | 'after-copy';
    predicate: string | null;
    before: RecordingReadDiagnostic;
    after: RecordingReadDiagnostic | null;
    readFrom: number;
    ringSize: number;
    beforeCount: number | null;
    afterCount: number | null;
};

type RingReceipt = {
    diagnostic: RecordingAcquireDiagnostic;
    localReadHead: number;
    totalSamplesWritten: number;
    phase: 'poll' | 'final';
    stopRequested: boolean;
    expectedStopCount: number | null;
};
type CaptureFrames = { frame: number; count: number };
type CaptureProbe = {
    node: AudioWorkletNode;
    readFrames: () => CaptureFrames | null;
    holdPublicationInFlight: (capture: CaptureFrames) => void;
    stoppedSamples: number | null;
    ringReceipt?: {
        sideband: Int32Array;
        start: { type?: string; startFrame?: number; endFrame?: number } | null;
        stop: { type?: string; startFrame?: number; endFrame?: number } | null;
        workerStop: number | null;
        rejection: RingReceipt | null;
    };
};
type SharedTap = { pcm: Float32Array; stamps: Int32Array };
type TerminalMonitor = ReturnType<typeof import('./loopStationTerminalMonitorWitness').createTerminalMonitorWitness>;
type TerminalMonitorWitness = ReturnType<TerminalMonitor['connect']>;
type TerminalBaseChannel = { pcm: Float32Array; dryPeak: number; gain: number; gainFrame: number | null };
type TerminalBase = {
    frame: number;
    frames: number;
    frontier: number;
    channels: [TerminalBaseChannel, TerminalBaseChannel];
};
type ThreeBeatWitness = ReturnType<typeof import('./loopStationThreeBeatWitness').createThreeBeatWitness>;
type LoopWitness = Omit<LoopReplayWitness, 'captures'> & {
    shared: SharedTap | null;
    terminalMonitor?: TerminalMonitorWitness;
    terminalBase?: TerminalBase;
    snapshotThreeBeatTap?: (frame: number) => ReturnType<ThreeBeatWitness['snapshot']>;
    threeBeatStartupProgress?: () => ReturnType<ThreeBeatWitness['startupProgress']>;
    captures: CaptureProbe[];
    stops: number[];
    previewReports: {
        type: string;
        renderFrame?: number;
        frameBudget?: number;
        reserve?: number;
        frame?: number;
        publishedThrough?: number;
    }[];
};

type LatencyReceipt = { frame: number; input: number; base: number; output: number; track: number };
type OnsetReceipt = {
    buffers: AudioBuffer[];
    expectedFrames: number | null;
    starts: { requestedSeconds: number; beforeFrame: number; afterFrame: number; buffer: AudioBuffer }[];
    setup: LatencyReceipt;
    beforeRecord: LatencyReceipt | null;
    recorderStart: LatencyReceipt | null;
    readLatency: () => LatencyReceipt;
};
type WitnessWindow = Window & {
    __transportStartupStatus?: 'pending' | 'ok' | 'setup-failed';
    __firstPassWitness?: LoopWitness;
    __onsetReceipt?: OnsetReceipt;
    __readTransportStartup?: () => unknown;
};

async function attachAudioWitness(
    page: Page,
    trackId: string,
    useSharedTap: boolean | 'terminal' | 'three-beat-evidence' = false,
    inputLatency = FIXTURE_INPUT_LATENCY_SECONDS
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
            const layout: typeof import('../../src/infra/audioWorklet/recordingRingLayout') =
                await import('/src/infra/audioWorklet/recordingRingLayout.ts');
            const controlInts: number = layout.RECORDING_RING_CONTROL_INTS;
            if (!Number.isInteger(controlInts) || controlInts <= 0) {
                throw new Error(
                    `Loop Station witness needs a positive integer RECORDING_RING_CONTROL_INTS, received ${String(controlInts)}`
                );
            }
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
            let terminal: TerminalMonitor | null = null;
            if (useSharedTap === 'terminal') {
                const modulePath = '/tests/e2e/loopStationTerminalMonitorWitness.ts';
                const { createTerminalMonitorWitness }: typeof import('./loopStationTerminalMonitorWitness') =
                    await import(modulePath);
                terminal = createTerminalMonitorWitness(capacity);
            }
            // The witnesses date their quanta with the production frame clock, never a copy of it.
            const frameClockUrl = new URL('/src/infra/audioWorklet/workletFrameClock.ts', location.href).href;
            const moduleUrl = URL.createObjectURL(
                new Blob(
                    [
                        `
            import { advanceWorkletFrameClock, createWorkletFrameClock } from '${frameClockUrl}';

            class LoopStationTestTap extends AudioWorkletProcessor {
                constructor({ processorOptions }) {
                    super();
                    this.shared = processorOptions.shared;
                    if (processorOptions.terminalCallbacks) {
                        this.callbacks = new LoopStationTerminalTapCallbacks(processorOptions.terminalCallbacks);
                    } else {
                        this.callbacks = processorOptions.callbacks
                            ? new LoopStationTapCallbacks(processorOptions.callbacks)
                            : null;
                    }
                    this.clock = createWorkletFrameClock();
                }
                process(inputs, [[silence]]) {
                    const observedFrame = currentFrame;
                    const blockStart = advanceWorkletFrameClock(this.clock, observedFrame, silence.length);
                    if (!this.shared) {
                        const [output, input, reference] = inputs;
                        this.port.postMessage({ frame: blockStart, output, input, reference });
                        return true;
                    }
                    const { pcm, stamps } = this.shared;
                    const capacity = stamps.length - 1;
                    if (this.callbacks) {
                        this.callbacks.begin(inputs, silence.length, Atomics.load(stamps, 0), blockStart, observedFrame);
                    }
                    for (let i = 0; i < silence.length; i++) {
                        const frame = blockStart + i;
                        const slot = frame % capacity;
                        for (let side = 0; side < 3; side++) {
                            pcm[slot * 6 + side * 2] = inputs[side]?.[0]?.[i] ?? 0;
                            pcm[slot * 6 + side * 2 + 1] = inputs[side]?.[1]?.[i] ?? 0;
                        }
                        stamps[slot + 1] = frame + 1;
                    }
                    const frontier = blockStart + silence.length;
                    Atomics.store(stamps, 0, frontier);
                    this.callbacks?.complete(frontier);
                    return true;
                }
            }
            registerProcessor('loop-station-test-tap', LoopStationTestTap);

        `,
                        threeBeat?.workletSource ?? '',
                        terminal?.workletSource ?? '',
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
                processorOptions: {
                    shared,
                    callbacks: threeBeat?.primaryCallbacks,
                    terminalCallbacks: terminal?.primaryCallbacks,
                },
            });
            const silentPull = context.createGain();
            silentPull.gain.value = 0;
            tap.connect(silentPull).connect(context.destination);
            audioEngineInternals.monitorDimNode.connect(tap, 0, 0);
            (window as MarkerInputWindow).__loopStationMarkerInput?.signal.connect(tap, 0, 2);
            const terminalMonitor =
                shared && terminal ? terminal.connect(context, audioEngineInternals.monitorDimNode, shared) : undefined;
            threeBeat?.connectMirror(context, audioEngineInternals.monitorDimNode);
            const rate = context.sampleRate;
            const latencySeconds = {
                input: inputLatency,
                base: context.baseLatency,
                output: context.outputLatency,
                track: getCompensationDelay(id),
            };
            const readLatency = (): LatencyReceipt => ({
                frame: Math.round(context.currentTime * rate),
                input: inputLatency,
                base: context.baseLatency,
                output: context.outputLatency,
                track: getCompensationDelay(id),
            });
            let onset: OnsetReceipt | undefined;
            if (useSharedTap === 'three-beat-evidence') {
                onset = {
                    buffers: [],
                    expectedFrames: null,
                    starts: [],
                    setup: { frame: Math.round(context.currentTime * rate), ...latencySeconds },
                    beforeRecord: null,
                    recorderStart: null,
                    readLatency,
                };
            }
            (window as WitnessWindow).__onsetReceipt = onset;
            if (onset) {
                const createBuffer = context.createBuffer.bind(context);
                context.createBuffer = (...args) => {
                    const buffer = createBuffer(...args);
                    if (
                        buffer.numberOfChannels === 2 &&
                        buffer.sampleRate === rate &&
                        buffer.length === onset.expectedFrames
                    ) {
                        onset.buffers.push(buffer);
                    }
                    return buffer;
                };
            }
            let frontier = 0;
            const witness: LoopWitness = {
                shared,
                terminalMonitor,
                snapshotThreeBeatTap: shared && threeBeat ? threeBeat.snapshot.bind(null, shared) : undefined,
                threeBeatStartupProgress: threeBeat?.startupProgress,
                blocks: new Map(),
                captures: [],
                launches: [],
                stops: [],
                finalized: null,
                previewReports: [],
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

            const capturesBySab =
                useSharedTap === 'three-beat-evidence' ? new WeakMap<SharedArrayBuffer, CaptureProbe>() : null;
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
                        holdPublicationInFlight: ({ frame, count }) => {
                            const fixtureControl = new Int32Array(
                                new SharedArrayBuffer(controlInts * Int32Array.BYTES_PER_ELEMENT)
                            );
                            clock.beginRecordingRingWrite(fixtureControl);
                            clock.storeRecordingSampleZeroContextFrame(fixtureControl, frame);
                            clock.storeRecordingSampleCount(fixtureControl, count);
                            clock.completeRecordingRingWrite(fixtureControl);
                            clock.beginRecordingRingWrite(fixtureControl);
                            // Redirect only this test probe so the live recorder can keep publishing.
                            control = fixtureControl;
                            if (
                                clock.readRecordingPublication(fixtureControl).status !== 'retry' ||
                                probe.readFrames() !== null
                            ) {
                                throw new Error(
                                    'The in-flight stereo publication must make the capture probe return null'
                                );
                            }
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
                                control = new Int32Array(message.sab, 0, controlInts);
                                if (useSharedTap === 'three-beat-evidence') {
                                    probe.ringReceipt = {
                                        sideband: new Int32Array(
                                            new SharedArrayBuffer(
                                                clock.RECORDING_DIAGNOSTIC.words * Int32Array.BYTES_PER_ELEMENT
                                            )
                                        ),
                                        start: null,
                                        stop: null,
                                        workerStop: null,
                                        rejection: null,
                                    };
                                    capturesBySab?.set(message.sab, probe);
                                    args[0] = { ...message, ringDiagnosticSab: probe.ringReceipt.sideband.buffer };
                                }
                            }
                            if (probe.ringReceipt && message?.type === 'start') {
                                if (onset) {
                                    onset.recorderStart = readLatency();
                                }
                                probe.ringReceipt.start = message;
                            }
                            if (probe.ringReceipt && message?.type === 'stop') {
                                probe.ringReceipt.stop = message;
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
                    if (String(url).includes('loopStationOverdubWorker')) {
                        this.addEventListener(
                            'message',
                            ({ data }: MessageEvent<LoopWitness['previewReports'][number]>) => {
                                witness.previewReports.push(data);
                            }
                        );
                    }
                    if (!String(url).includes('recordingWorker')) {
                        return;
                    }
                    let tempFile: string | undefined;
                    let capture: CaptureProbe | undefined;
                    this.postMessage = new Proxy(this.postMessage, {
                        apply(post, receiver, args) {
                            const message = args[0] as
                                | { type?: string; tempFile?: string; sab?: unknown; expectedFinalSampleCount?: number }
                                | undefined;
                            if (message?.type === 'init') {
                                tempFile = message.tempFile;
                                if (message.sab instanceof SharedArrayBuffer) {
                                    capture = capturesBySab?.get(message.sab);
                                }
                                if (capture?.ringReceipt) {
                                    args[0] = { ...message, ringDiagnostics: true };
                                }
                            }
                            if (message?.type === 'stop' && capture?.ringReceipt) {
                                capture.ringReceipt.workerStop = message.expectedFinalSampleCount ?? null;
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
                            message?: string;
                            ringReceipt?: RingReceipt;
                        }>) => {
                            if (
                                data.type === 'error' &&
                                data.message === 'Recording ring protocol became invalid; take abandoned' &&
                                capture?.ringReceipt &&
                                capture.ringReceipt.rejection === null
                            ) {
                                capture.ringReceipt.rejection = data.ringReceipt ?? null;
                            }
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
                    if (onset) {
                        const buffer = this.buffer;
                        const beforeFrame = Math.round(context.currentTime * rate);
                        Reflect.apply(realStart, this, args);
                        onset.starts.push({
                            requestedSeconds: when,
                            beforeFrame,
                            afterFrame: Math.round(context.currentTime * rate),
                            buffer,
                        });
                        return;
                    }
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
        { id: trackId, inputLatency, useSharedTap }
    );
}

async function observeLoop(page: Page, launchIndex: number) {
    await waitForLoopReplay(page, launchIndex);
    return page.evaluate(readLoopReplay, launchIndex);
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
    await region
        .getByRole('button', { name: `New slot, row 1 on ${LOOP_TRACK_NAME}`, exact: true })
        .first()
        .click();
    const record = region.getByRole('button', { name: `Record or overdub slot 1 on ${LOOP_TRACK_NAME}`, exact: true });
    await record.click();
    await expect(region.getByText('Recording', { exact: true })).toBeVisible();
    await expect
        .poll(() =>
            page.evaluate(() => (window as WitnessWindow).__firstPassWitness?.captures[0]?.readFrames()?.count ?? 0)
        )
        .toBeGreaterThanOrEqual(2 * 65_673);
    await region.getByRole('button', { name: `Finish slot 1 on ${LOOP_TRACK_NAME}`, exact: true }).click();
    await expect(region.getByText('Playing', { exact: true })).toBeVisible();
    await expect(region.getByText('1 layer', { exact: true })).toBeVisible();
    const first = await observeLoop(page, 0);
    expect(first.finalized).toMatchObject({ rate: first.rate, channels: 2, frame: first.capture.frame });
    expect(first.stoppedSamples).toBe(first.capture.count);
    expect(first.stoppedSamples % first.finalized.channels).toBe(0);
    expect(first.capturedFrames).toBeGreaterThanOrEqual(65_673);
    expect(first.finalized.frames).toBe(first.capturedFrames);
    const fadeFrames = Math.floor(0.003 * first.rate);
    const expectedTail = first.offsetFrames >= fadeFrames ? first.offsetFrames : first.offsetFrames + fadeFrames;
    expect(first.launch).toMatchObject({ frames: first.capturedFrames - expectedTail, channels: 2, offset: 0 });
    expect(first.capturedWhileSilent).toEqual([0, 0]);
    const backingReads = await assertPunchRecordingBackingReads(
        page,
        first.finalized.tempFile,
        first.finalized.frames,
        first.finalized.channels
    );
    expect(backingReads.reads.length).toBeGreaterThanOrEqual(3);
    expect(guardedWorkerRequests()).toBeGreaterThan(0);

    await region.getByRole('button', { name: `Stop slot 1 on ${LOOP_TRACK_NAME}`, exact: true }).click();
    await expect(region.getByText('Stopped', { exact: true })).toBeVisible();
    const silence = await observeStopSilence(page);
    expect(silence.peak).toBe(0);
    await region.getByRole('button', { name: `Play slot 1 on ${LOOP_TRACK_NAME}`, exact: true }).click();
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
                expect(channel.frame).toBe(run.launch.frame + pass * run.launch.frames);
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
        const installTransportStartup = async (): Promise<void> => {
            const [{ getSchedulerSessionDiagnostics, getSchedulerTimingDiagnostics }, { getAudioContext }] =
                await Promise.all([
                    import('/src/modules/Transport/useCases/index.ts'),
                    import('/src/modules/AudioEngine/useCases/index.ts'),
                ]);
            (window as WitnessWindow).__readTransportStartup = () => {
                const context = getAudioContext();
                const sink = 'sinkId' in context ? context.sinkId : undefined;
                const witness = (window as WitnessWindow).__firstPassWitness;
                const { workerPresent, generation } = getSchedulerSessionDiagnostics();
                const timing = getSchedulerTimingDiagnostics();
                let sinkCategory = 'unavailable';
                if (typeof sink === 'string') {
                    sinkCategory = sink === '' ? 'default' : 'explicit device';
                } else if (typeof sink === 'object' && sink !== null && 'type' in sink && sink.type === 'none') {
                    sinkCategory = 'silent';
                }
                return {
                    context: {
                        state: context.state,
                        currentTime: context.currentTime,
                        sink: sinkCategory,
                    },
                    render: {
                        primaryFrontier: witness?.outputFrames() ?? null,
                        mirror: witness?.threeBeatStartupProgress?.() ?? null,
                    },
                    scheduler: {
                        workerPresent,
                        generation,
                        timing: {
                            messagesReceived: timing.messagesReceived,
                            lastSequence: timing.lastSequence,
                            sequenceGaps: timing.sequenceGaps,
                            ticksSettled: timing.ticksSettled,
                            ticksSkippedInFlight: timing.ticksSkippedInFlight,
                            ticksSkippedBehindOverrun: timing.ticksSkippedBehindOverrun,
                        },
                    },
                };
            };
            (window as WitnessWindow).__transportStartupStatus = 'ok';
        };
        (window as WitnessWindow).__transportStartupStatus = 'pending';
        void installTransportStartup().catch(() => {
            (window as WitnessWindow).__transportStartupStatus = 'setup-failed';
        });
        await executeAppAction({ type: 'setTimeSignature', payload: { numerator: 3, denominator: 4 } });
        await executeAppAction({ type: 'setTempo', payload: { bpm: 60 } });
    });

    const region = page.getByRole('region', { name: 'Loop station' });
    const record = region.getByRole('button', { name: `Record or overdub slot 1 on ${LOOP_TRACK_NAME}`, exact: true });
    await region
        .getByRole('button', { name: `New slot, row 1 on ${LOOP_TRACK_NAME}`, exact: true })
        .first()
        .click();
    const readStartupSample = () =>
        page.evaluate(async () => {
            const { playheadClockRef, transportStore }: typeof import('../../src/modules/Transport/stores') =
                await import('/src/modules/Transport/stores/index.ts');
            let diagnostics: unknown = null;
            let diagnosticStatus: 'pending' | 'ok' | 'setup-failed' | 'read-failed' =
                (window as WitnessWindow).__transportStartupStatus ?? 'pending';
            try {
                diagnostics = (window as WitnessWindow).__readTransportStartup?.() ?? null;
            } catch {
                diagnosticStatus = 'read-failed';
            }
            const transport = transportStore.value;
            return {
                monotonicMs: performance.now(),
                clock: {
                    beat: playheadClockRef.beat,
                    audioTimeSeconds: playheadClockRef.audioTimeSeconds,
                    generation: playheadClockRef.generation,
                    hold: playheadClockRef.hold,
                },
                transport: {
                    isPlaying: transport?.isPlaying ?? null,
                    playheadPosition: transport?.playheadPosition ?? null,
                },
                diagnostics,
                diagnosticStatus,
                unavailable: ['raw producer count', 'resume verdict', 'strip result'],
            };
        });
    type StartupSample = Awaited<ReturnType<typeof readStartupSample>>;
    const beforeStartup = await readStartupSample().catch(() => null);
    await page.getByTestId('transport-play').click();
    let first: StartupSample | null = null;
    let last: StartupSample | null = null;
    let lastWithDiagnostics: StartupSample | null = null;
    try {
        await expect
            .poll(async () => {
                const current = await readStartupSample();
                first ??= current;
                last = current;
                if (current.diagnostics !== null) {
                    lastWithDiagnostics = current;
                }
                return current.clock.beat;
            })
            .toBeGreaterThan(0.2);
    } catch (error) {
        try {
            await testInfo.attach('transport-startup-failure.json', {
                body: JSON.stringify({ before: beforeStartup, first, last, lastWithDiagnostics }),
                contentType: 'application/json',
            });
        } catch {
            testInfo.annotations.push({
                type: 'incomplete-diagnostics',
                description: 'Transport startup failure attachment could not be retained.',
            });
        }
        throw error;
    }
    const readAnchor = () =>
        page.evaluate(async () => {
            const { playheadClockRef }: typeof import('../../src/modules/Transport/stores') =
                await import('/src/modules/Transport/stores/index.ts');
            return { beat: playheadClockRef.beat, seconds: playheadClockRef.audioTimeSeconds };
        });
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
        const onset = (window as WitnessWindow).__onsetReceipt;
        if (onset) {
            onset.expectedFrames = period;
            onset.beforeRecord = onset.readLatency();
        }
        return { start, end, startBeat, period, rate, markers };
    });
    try {
        await record.click();
        await expect(region.getByText('Record queued', { exact: true })).toBeVisible();
        // The queued pass can be called off from the disc; the record key waits.
        await expect(
            region.getByRole('button', { name: `Stop slot 1 on ${LOOP_TRACK_NAME}`, exact: true })
        ).toBeEnabled();
        await expect(record).toBeDisabled();
        await expect(region.getByText('Recording', { exact: true })).toBeVisible();
        await expect.poll(async () => (await readAnchor()).beat).toBeGreaterThan(expected.startBeat + 0.8);
        expect((await readAnchor()).beat).toBeLessThan(expected.startBeat + 3);
        await region.getByRole('button', { name: `Finish slot 1 on ${LOOP_TRACK_NAME}`, exact: true }).click();
        await expect(region.getByText('Finish queued', { exact: true })).toBeVisible();
        await expect(region.getByText('Playing', { exact: true })).toBeVisible();
    } catch (error) {
        try {
            const receipt = await page.evaluate(async () => {
                const clock: typeof import('../../src/modules/AudioEngine/models/RecordingRingProtocol') =
                    await import('/src/modules/AudioEngine/models/RecordingRingProtocol.ts');
                const capture = (window as WitnessWindow).__firstPassWitness?.captures.find(
                    (item) => item.ringReceipt?.rejection
                );
                const receipt = capture?.ringReceipt;
                if (!capture || !receipt) {
                    return null;
                }
                const rejectedRead =
                    receipt.rejection?.diagnostic.stage === 'after-copy'
                        ? receipt.rejection.diagnostic.after
                        : receipt.rejection?.diagnostic.before;
                let producer = null;
                if (rejectedRead?.snapshot?.framePresent === -1) {
                    producer = clock.readRecordingProducerDiagnostic(receipt.sideband);
                }
                return {
                    start: receipt.start,
                    stop: receipt.stop,
                    stoppedSamples: capture.stoppedSamples,
                    expectedFinalSampleCount: receipt.workerStop,
                    rejection: receipt.rejection,
                    producer,
                };
            });
            if (receipt) {
                await testInfo.attach('recording-ring-first-rejection', {
                    body: JSON.stringify(receipt, null, 2),
                    contentType: 'application/json',
                });
            }
        } catch {
            throw error;
        }
        throw error;
    }
    await expect
        .poll(
            () =>
                page.evaluate(
                    ({ end, period }) => {
                        const witness = (window as WitnessWindow).__firstPassWitness;
                        const first = witness?.launches[0];
                        if (!witness || !first) {
                            return false;
                        }
                        const firstFullPassStart = end + Math.ceil((first.frame - end) / period) * period;
                        return witness.outputFrames() >= firstFullPassStart + 2 * period;
                    },
                    { end: expected.end, period: expected.period }
                ),
            { timeout: 16_000 }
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

        function onsetEvidence() {
            try {
                const onset = (window as WitnessWindow).__onsetReceipt;
                if (!onset) {
                    return { status: 'missing' as const };
                }
                const started = onset.starts.at(0);
                const candidates = onset.buffers.filter((buffer) => buffer !== started?.buffer);
                function spans(buffer: AudioBuffer) {
                    if (buffer.numberOfChannels !== 2 || buffer.length !== period || buffer.sampleRate !== rate) {
                        return {
                            status: 'unexpected-shape' as const,
                            channels: buffer.numberOfChannels,
                            frames: buffer.length,
                            rate: buffer.sampleRate,
                        };
                    }
                    const left = buffer.getChannelData(0);
                    const right = buffer.getChannelData(1);
                    const found: { from: number; until: number; left: number; right: number }[] = [];
                    let span: (typeof found)[number] | undefined;
                    for (let frame = 0; frame < period; frame++) {
                        const leftSample = left[frame] ?? 0;
                        const rightSample = right[frame] ?? 0;
                        if (Math.abs(leftSample) < 0.001 && Math.abs(rightSample) < 0.001) {
                            span = undefined;
                            continue;
                        }
                        if (!span) {
                            span = { from: frame, until: frame, left: leftSample, right: rightSample };
                            found.push(span);
                        }
                        span.until = frame + 1;
                    }
                    return { status: 'available' as const, spans: found };
                }
                const candidate = candidates.at(0);
                let rawReadCandidate:
                    | { status: 'unique-shape-candidate'; pcm: ReturnType<typeof spans> }
                    | { status: 'source-missing' | 'ambiguous' | 'missing'; count: number };
                if (!started) {
                    rawReadCandidate = { status: 'source-missing', count: candidates.length };
                } else if (candidates.length === 1 && candidate) {
                    rawReadCandidate = { status: 'unique-shape-candidate', pcm: spans(candidate) };
                } else if (candidates.length > 0) {
                    rawReadCandidate = { status: 'ambiguous', count: candidates.length };
                } else {
                    rawReadCandidate = { status: 'missing', count: 0 };
                }
                let source: {
                    requestedSeconds: number;
                    beforeFrame: number;
                    afterFrame: number;
                    pcm: ReturnType<typeof spans>;
                } | null = null;
                if (started) {
                    source = {
                        requestedSeconds: started.requestedSeconds,
                        beforeFrame: started.beforeFrame,
                        afterFrame: started.afterFrame,
                        pcm: spans(started.buffer),
                    };
                }
                return {
                    status: 'available' as const,
                    setup: onset.setup,
                    beforeRecord: onset.beforeRecord,
                    recorderStart: onset.recorderStart,
                    source,
                    rawReadCandidate,
                };
            } catch (error) {
                return { status: 'unavailable' as const, reason: String(error) };
            }
        }
        const onset = onsetEvidence();
        try {
            const firstFullPassStart = end + Math.ceil((launch.frame - end) / period) * period;
            const reference = scan(4, start - rate, end + rate);
            const input = scan(2, start - rate, end);
            const output = scan(0, firstFullPassStart, firstFullPassStart + 2 * period);
            let nativeFrameClock: ReturnType<typeof snapshot>['nativeFrameClock'] | null = null;
            let nativeFrameClockError: string | null = null;
            try {
                const first = output.at(0);
                if (first) {
                    nativeFrameClock = snapshot(first.from).nativeFrameClock;
                }
            } catch (error) {
                nativeFrameClockError = String(error);
            }
            return {
                measured: {
                    onset,
                    nativeFrameClock,
                    nativeFrameClockError,
                    launch,
                    firstFullPassStart,
                    finalized: witness.finalized,
                    actual: capture.readFrames(),
                    stoppedSamples: capture.stoppedSamples,
                    offset: witness.offsetFrames,
                    reference,
                    input,
                    output,
                },
            };
        } catch (error) {
            if (!(error instanceof MissingStamp)) {
                throw error;
            }
            const { frame, stamp, channel, from, until, message } = error;
            const { primary, mirror, nativeFrameClock } = snapshot(frame);
            const actual = capture.readFrames();
            const { tempFile: _, ...finalized } = witness.finalized;
            const path = { 0: 'monitor', 2: 'recorder-inlet', 4: 'stimulus-reference' };
            return {
                gap: {
                    message,
                    onset,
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
                    primary,
                    mirror,
                    nativeFrameClock,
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
    const fadeFrames = Math.floor(0.003 * expected.rate);
    const expectedTail = measured.offset >= fadeFrames ? measured.offset : measured.offset + fadeFrames;
    expect(measured.actual).toEqual({ frame: expected.start, count: 2 * (expected.period + expectedTail) });
    expect(measured.stoppedSamples).toBe(2 * (expected.period + expectedTail));
    expect(measured.finalized).toMatchObject({
        frame: expected.start,
        frames: expected.period + expectedTail,
        rate: expected.rate,
        channels: 2,
    });
    expect(measured.launch).toMatchObject({ frames: expected.period, channels: 2 });
    expect(measured.launch.frame).toBeGreaterThanOrEqual(expected.end);
    expect(measured.firstFullPassStart).toBeGreaterThanOrEqual(measured.launch.frame);
    expect((measured.firstFullPassStart - expected.end) % expected.period).toBe(0);
    expect(Math.round(measured.launch.offset * expected.rate)).toBe(
        (measured.launch.frame - expected.end) % expected.period
    );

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
        expect(heard.from).toBe(measured.firstFullPassStart + pass * expected.period + inputFrameInLoop);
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

test('Record starts a real overdub on the sounding loop', async ({ page }) => {
    const trackId = await openLoopStationWithStereoInput(page);
    await attachAudioWitness(page, trackId);
    const region = page.getByRole('region', { name: 'Loop station' });
    await region
        .getByRole('button', { name: `New slot, row 1 on ${LOOP_TRACK_NAME}`, exact: true })
        .first()
        .click();
    const record = region.getByRole('button', { name: `Record or overdub slot 1 on ${LOOP_TRACK_NAME}`, exact: true });
    await record.click();
    await expect(region.getByText('Recording', { exact: true })).toBeVisible();
    await expect
        .poll(() =>
            page.evaluate(() => (window as WitnessWindow).__firstPassWitness?.captures[0]?.readFrames()?.count ?? 0)
        )
        .toBeGreaterThanOrEqual(2 * 65_673);
    await region.getByRole('button', { name: `Finish slot 1 on ${LOOP_TRACK_NAME}`, exact: true }).click();
    await expect(region.getByText('Playing', { exact: true })).toBeVisible();
    const first = await observeLoop(page, 0);
    expect(first.passes[0]?.[0]?.gain).toBeGreaterThan(0.1);
    expect(first.passes[0]?.[1]?.gain).toBeGreaterThan(0.1);

    await record.click();
    await expect
        .poll(
            async () => ({
                capturesWithPcm: await page.evaluate(
                    () =>
                        (window as WitnessWindow).__firstPassWitness?.captures.filter((capture) => capture.readFrames())
                            .length
                ),
                firstPassRejection: await page
                    .getByTestId('notification-toast')
                    .getByText('This slot already holds a first pass.', { exact: true })
                    .isVisible(),
            }),
            { timeout: 3_000 }
        )
        .toEqual({ capturesWithPcm: 2, firstPassRejection: false });
    await expect(region.getByText('Dubbing', { exact: true })).toBeVisible();
});

async function waitForWitnessFrame(page: Page, frame: number): Promise<void> {
    await expect
        .poll(() => page.evaluate(() => (window as WitnessWindow).__firstPassWitness?.outputFrames() ?? 0), {
            timeout: 12_000,
        })
        .toBeGreaterThanOrEqual(frame);
}

async function waitForAdmittedStereoOverdub(page: Page): Promise<CaptureFrames> {
    let capture: CaptureFrames | null | undefined;
    await expect
        .poll(async () => {
            capture = await page.evaluate(() =>
                (window as WitnessWindow).__firstPassWitness?.captures[1]?.readFrames()
            );
            return capture;
        })
        .toBeTruthy();
    if (!capture) {
        throw new Error('The overdub did not admit the independent stereo input');
    }
    return capture;
}

async function readWitnessLaunch(page: Page, index: number): Promise<Launch> {
    const read = () => page.evaluate((i) => (window as WitnessWindow).__firstPassWitness?.launches.at(i), index);
    await expect.poll(read).toBeDefined();
    const launch = await read();
    if (!launch) {
        throw new Error('The expected loop source did not start');
    }
    return launch;
}

async function archiveTerminalBase(page: Page, base: Launch): Promise<void> {
    await page.evaluate(({ frame, frames }) => {
        const witness = (window as WitnessWindow).__firstPassWitness;
        const capture = witness?.captures[0]?.readFrames();
        const tap = witness?.shared;
        const monitor = witness?.terminalMonitor;
        if (!witness || !capture || !tap || !monitor) {
            throw new Error('Missing first-pass input or output provenance');
        }
        const readMonitor = monitor.read;
        const inputOrigin = capture.frame + witness.offsetFrames;
        const { pcm, stamps } = tap;
        const capacity = stamps.length - 1;

        function read(frame: number, lane: 0 | 1 | 2 | 3): number {
            if (lane === 0 || lane === 1) {
                return readMonitor(frame, lane);
            }
            const index = frame % capacity;
            if (stamps[index + 1] !== frame + 1) {
                throw new Error(`Missing first-pass sample at frame ${frame}`);
            }
            return pcm[index * 6 + lane];
        }

        function measure(channel: 0 | 1): TerminalBaseChannel {
            const samples = new Float32Array(frames);
            const inputLane = channel === 0 ? 2 : 3;
            let dryPeak = 0;
            let gain = 0;
            let gainFrame: number | null = null;
            for (let phase = 0; phase < frames; phase++) {
                const original = read(frame + phase, channel);
                samples[phase] = original;
                if (Math.abs(original) <= dryPeak) {
                    continue;
                }
                const inputFrame = inputOrigin + phase;
                const raw = read(inputFrame, inputLane);
                if (Math.abs(raw) > 0.1) {
                    gain = original / raw;
                    dryPeak = Math.abs(original);
                    gainFrame = inputFrame;
                }
            }
            return { pcm: samples, dryPeak, gain, gainFrame };
        }

        // Later overdub and replay observations can outlive the first pass in the sample ring.
        witness.terminalBase = { frame, frames, frontier: witness.outputFrames(), channels: [measure(0), measure(1)] };
    }, base);
}

async function readCancelledInputMarker(page: Page, marker: FixtureMarker & { throughFrame: number }) {
    return page.evaluate(({ frame, left, right, throughFrame }) => {
        const witness = (window as WitnessWindow).__firstPassWitness;
        const probe = witness?.captures[2];
        const capture = probe?.readFrames();
        const tap = witness?.shared;
        if (!witness || !probe || !capture || !tap || probe.node.channelCount !== 2 || capture.count % 2 !== 0) {
            throw new Error('Missing the cancelled recorder’s stable stereo publication');
        }
        const { pcm, stamps } = tap;
        const capacity = stamps.length - 1;
        const frontier = witness.outputFrames();
        const captureEnd = capture.frame + capture.count / 2;
        const from = Math.max(frame, capture.frame, frontier - capacity);
        const until = Math.min(throughFrame, captureEnd, frontier);
        for (let sampleFrame = from; sampleFrame < until; sampleFrame++) {
            const index = sampleFrame % capacity;
            const stamp = Atomics.load(stamps, index + 1);
            if (stamp !== sampleFrame + 1) {
                continue;
            }
            const inletLeft = pcm[index * 6 + 2];
            const inletRight = pcm[index * 6 + 3];
            if (
                Math.abs(inletLeft - left) < 0.02 &&
                Math.abs(inletRight - right) < 0.02 &&
                Atomics.load(stamps, index + 1) === stamp
            ) {
                return { sourceFrame: frame, sampleFrame, stamp, capture, captureEnd, frontier, inletLeft, inletRight };
            }
        }
        throw new Error(
            `Cancelled stereo marker ${left}/${right} was absent from stamped recorder input in admitted frames [${from}, ${until})`
        );
    }, marker);
}

test('commits two complete stereo overdubs with feedback and preserves the mix after a cancelled capture', async ({
    page,
}, testInfo) => {
    const trackId = await openLoopStationWithStereoInput(page, { markers: true });
    await attachAudioWitness(page, trackId, 'terminal');
    const region = page.getByRole('region', { name: 'Loop station' });
    const record = region.getByRole('button', { name: `Record or overdub slot 1 on ${LOOP_TRACK_NAME}`, exact: true });
    const finish = region.getByRole('button', { name: `Finish slot 1 on ${LOOP_TRACK_NAME}`, exact: true });
    await region
        .getByRole('button', { name: `New slot, row 1 on ${LOOP_TRACK_NAME}`, exact: true })
        .first()
        .click();
    await record.click();
    await expect(region.getByText('Recording', { exact: true })).toBeVisible();

    const baseMarker = await page.evaluate(() => {
        const witness = (window as WitnessWindow).__firstPassWitness;
        const input = (window as MarkerInputWindow).__loopStationMarkerInput;
        if (!witness || !input) {
            throw new Error('Missing browser stereo fixture');
        }
        const frame = witness.outputFrames() + Math.round(0.3 * witness.rate);
        input.schedule([{ frame, left: 0.35, right: -0.3 }]);
        return { frame, rate: witness.rate };
    });
    await waitForWitnessFrame(page, baseMarker.frame + Math.round(1.05 * baseMarker.rate));
    await finish.click();
    const base = await readWitnessLaunch(page, 0);
    await waitForWitnessFrame(page, base.frame + base.frames);
    expect(base.channels).toBe(2);
    await archiveTerminalBase(page, base);

    const more = region.getByRole('button', { name: `More actions for slot 1 on ${LOOP_TRACK_NAME}`, exact: true });
    await more.click();
    const feedback = page.getByRole('slider', { name: /Overdub feedback.*slot 1/ });
    await expect(feedback).toHaveAttribute('aria-valuetext', '100%');
    await feedback.press('Home');
    for (let percent = 0; percent < 50; percent += 10) {
        await feedback.press('PageUp');
    }
    await expect(feedback).toHaveAttribute('aria-valuetext', '50%');
    // The key now states the lowered feedback in its name.
    await region
        .getByRole('button', {
            name: `More actions for slot 1 on ${LOOP_TRACK_NAME}, overdub feedback 50%`,
            exact: true,
        })
        .click();
    await expect(feedback).toHaveCount(0);
    await page.getByTestId('transport-play').click();
    await expect
        .poll(() =>
            page.evaluate(async () => {
                const { transportStore }: typeof import('../../src/modules/Transport/stores') =
                    await import('/src/modules/Transport/stores/index.ts');
                return transportStore.value?.isPlaying;
            })
        )
        .toBe(true);

    const startGestureFrame = await page.evaluate(({ frame, frames }) => {
        const witness = (window as WitnessWindow).__firstPassWitness;
        if (!witness) {
            throw new Error('Missing production monitor output');
        }
        const nextPass = Math.floor((witness.outputFrames() - frame) / frames) + 1;
        return frame + nextPass * frames + Math.round(frames * 0.08);
    }, base);
    await waitForWitnessFrame(page, startGestureFrame);
    await record.click();
    await expect(region.getByText('Dubbing', { exact: true })).toBeVisible();
    const admittedCapture = await waitForAdmittedStereoOverdub(page);
    const markerAdmission = { ...base, admittedCapture };

    const program = await page.evaluate(({ frame, frames, admittedCapture }) => {
        const witness = (window as WitnessWindow).__firstPassWitness;
        const input = (window as MarkerInputWindow).__loopStationMarkerInput;
        const overdub = witness?.captures[1];
        if (!witness || !input || !overdub) {
            throw new Error('Missing browser stereo overdub fixture');
        }
        overdub.holdPublicationInFlight(admittedCapture);
        const alignedStart = admittedCapture.frame - witness.offsetFrames;
        const firstWrap = frame + (Math.floor((alignedStart - frame) / frames) + 1) * frames;
        const markers = [
            { frame: firstWrap - Math.round(0.2 * frames), left: -0.31, right: 0.2 },
            { frame: firstWrap + Math.round(0.3 * frames), left: 0.27, right: 0.19 },
            { frame: firstWrap + frames + Math.round(0.3 * frames), left: -0.1, right: 0.23 },
            { frame: firstWrap + 2 * frames + Math.round(0.18 * frames), left: 0.15, right: -0.23 },
        ];
        input.schedule(markers);
        return { firstWrap, alignedStart, markers };
    }, markerAdmission);

    await waitForWitnessFrame(page, program.firstWrap + 2 * base.frames + Math.round(0.5 * base.frames));
    await finish.click();
    await expect(region.getByText('Playing', { exact: true })).toBeVisible();
    await expect(region.getByText('2 layers', { exact: true })).toBeVisible();
    const mixed = await readWitnessLaunch(page, 1);
    await waitForWitnessFrame(page, mixed.frame + 2 * mixed.frames);

    const cancel = region.getByRole('button', { name: `Stop slot 1 on ${LOOP_TRACK_NAME}`, exact: true });
    await record.click();
    await expect(region.getByText('Dubbing', { exact: true })).toBeVisible();
    await expect
        .poll(() => page.evaluate(() => (window as WitnessWindow).__firstPassWitness?.captures[2]?.readFrames()))
        .toBeTruthy();
    const cancelMarker = await page.evaluate(
        (stereo) => {
            const witness = (window as WitnessWindow).__firstPassWitness;
            const input = (window as MarkerInputWindow).__loopStationMarkerInput;
            if (!witness || !input) {
                throw new Error('Missing cancellation input fixture');
            }
            const frame = witness.outputFrames() + Math.round(0.25 * witness.rate);
            input.schedule([{ frame, ...stereo }]);
            return { frame, ...stereo, throughFrame: frame + Math.round(0.2 * witness.rate) };
        },
        { left: 0.7, right: -0.55 }
    );
    await waitForWitnessFrame(page, cancelMarker.throughFrame);
    const cancelledInput = await readCancelledInputMarker(page, cancelMarker);
    await cancel.click();
    await expect(region.getByText('2 layers', { exact: true })).toBeVisible();
    await expect(region.getByText('Stopped', { exact: true })).toBeVisible();
    await region.getByRole('button', { name: `Play slot 1 on ${LOOP_TRACK_NAME}`, exact: true }).click();
    const replay = await readWitnessLaunch(page, 2);
    await waitForWitnessFrame(page, replay.frame + replay.frames);

    const comparison = page.evaluate(
        ({ base, mixed, replay, program }) => {
            const witness = (window as WitnessWindow).__firstPassWitness;
            const capture = witness?.captures[1];
            const stopSamples = capture?.stoppedSamples;
            const tap = witness?.shared;
            const monitor = witness?.terminalMonitor;
            if (!witness || !capture || typeof stopSamples !== 'number' || !tap || !monitor || !witness.finalized) {
                throw new Error('Missing completed overdub capture or sample-indexed output');
            }
            const readMonitor = monitor.read;
            const archived = witness.terminalBase;
            if (!archived || archived.frame !== base.frame || archived.frames !== base.frames) {
                throw new Error('Missing the archived first stereo cycle');
            }
            const finalized = witness.finalized;
            const period = base.frames;
            const { pcm, stamps } = tap;
            const capacity = stamps.length - 1;
            function read(frame: number, lane: 0 | 1 | 2 | 3 | 4 | 5) {
                if (lane === 0 || lane === 1) {
                    return readMonitor(frame, lane);
                }
                const index = frame % capacity;
                if (stamps[index + 1] !== frame + 1) {
                    throw new Error(`Missing rendered sample at frame ${frame}`);
                }
                return pcm[index * 6 + lane];
            }

            const inputEnd = program.alignedStart + stopSamples / 2;
            const firstFull = program.firstWrap;
            const fullEnd = firstFull + 2 * period;
            const afterMix = [mixed.frame, mixed.frame + period, replay.frame];
            monitor.beginComparison(afterMix[0], afterMix[1], afterMix[2], period);
            const channels = ([0, 1] as const).map((channel) => {
                const inputLane = channel === 0 ? 2 : 3;
                const { pcm: dryCycle, dryPeak, gain } = archived.channels[channel];
                let modelError = 0;
                let stickyPlaybackError = 0;
                const fade = Math.floor(0.003 * witness.rate);
                for (let phase = 0; phase < period; phase++) {
                    const dry = dryCycle[phase];
                    const fromSeam = Math.min(phase, period - phase - 1);
                    const taper = Math.min(1, fromSeam / fade);
                    const first = firstFull + phase;
                    const wet = (frame: number) => read(frame + witness.offsetFrames, inputLane) * taper * gain;
                    const initial = first - period >= program.alignedStart ? wet(first - period) : 0;
                    const final = first + 2 * period < inputEnd ? wet(first + 2 * period) : 0;
                    const expected = ((dry + initial) * 0.5 + wet(first)) * 0.5 + wet(first + period) + final;
                    const mixedSample = monitor.readFirstRepeat(afterMix[0] + phase, channel, phase);
                    modelError = Math.max(modelError, Math.abs(mixedSample - expected));
                    for (const frame of afterMix.slice(1)) {
                        stickyPlaybackError = Math.max(
                            stickyPlaybackError,
                            Math.abs(monitor.readComparedRepeat(frame + phase, channel, phase) - mixedSample)
                        );
                    }
                }
                return { dryPeak, gain, modelError, stickyPlaybackError };
            });
            const inputs = program.markers.map(({ frame, left, right }) => {
                const radius = Math.round(0.1 * witness.rate);
                let first: number | null = null;
                let last: number | null = null;
                const reference = [read(frame + 256, 4), read(frame + 256, 5)];
                for (let sample = frame - radius; sample < frame + radius; sample++) {
                    if (Math.abs(read(sample, 2) - left) < 0.02 && Math.abs(read(sample, 3) - right) < 0.02) {
                        first ??= sample;
                        last = sample;
                    }
                }
                if (first === null || last === null) {
                    throw new Error(
                        `Independent stereo input marker at frame ${frame} did not reach the real recorder`
                    );
                }
                return {
                    sourceFrame: frame,
                    firstInputFrame: first,
                    samples: last - first + 1,
                    alignedPhase: (((first - witness.offsetFrames - base.frame) % period) + period) % period,
                    reference,
                };
            });
            const baseArchive = {
                frontier: archived.frontier,
                gainFrames: archived.channels.map(({ gainFrame }) => gainFrame),
            };
            return {
                inputEnd,
                fullEnd,
                rate: witness.rate,
                finalized,
                stopSamples,
                channels,
                inputs,
                baseArchive,
                monitorFallback: monitor.fallback,
            };
        },
        { base, mixed, replay, program }
    );

    const result = await comparison.catch(async (error: unknown) => {
        try {
            const receipt = await page.evaluate(() =>
                (window as WitnessWindow).__firstPassWitness?.terminalMonitor?.stampGap()
            );
            if (receipt) {
                await testInfo.attach('terminal-monitor-stamp-gap', {
                    body: JSON.stringify(receipt, null, 2),
                    contentType: 'application/json',
                });
            }
        } catch {
            throw error;
        }
        throw error;
    });

    await testInfo.attach('measured-loop-overdub-frames', {
        body: JSON.stringify({ base, mixed, replay, program, cancelledInput, result }, null, 2),
        contentType: 'application/json',
    });
    expect(result.inputEnd).toBeGreaterThan(result.fullEnd);
    expect(result.inputEnd).toBeLessThan(result.fullEnd + base.frames);
    expect(program.alignedStart).toBeGreaterThan(program.firstWrap - base.frames);
    expect((mixed.frame - base.frame) % base.frames).toBe(0);
    expect(mixed).toMatchObject({ frames: base.frames, channels: 2, offset: 0 });
    expect(result.finalized).toMatchObject({ channels: 2, frames: result.stopSamples / 2, rate: result.rate });
    for (const [index, marker] of program.markers.entries()) {
        expect(result.inputs[index]?.samples).toBeGreaterThan(1_000);
        expect(result.inputs[index]?.reference[0]).toBeCloseTo(marker.left, 5);
        expect(result.inputs[index]?.reference[1]).toBeCloseTo(marker.right, 5);
    }
    for (const channel of result.channels) {
        expect(channel.dryPeak).toBeGreaterThan(0.1);
        expect(channel.modelError).toBeLessThan(1e-5);
        expect(channel.stickyPlaybackError).toBeLessThan(1e-6);
    }
});

test('sounds stereo overdub and feedback on each next repetition before Finish', async ({ page }, testInfo) => {
    const inputLatency = 0.15;
    const trackId = await openLoopStationWithStereoInput(page, { markers: true, inputLatencySeconds: inputLatency });
    await attachAudioWitness(page, trackId, true, inputLatency);
    const region = page.getByRole('region', { name: 'Loop station' });
    const record = region.getByRole('button', { name: `Record or overdub slot 1 on ${LOOP_TRACK_NAME}`, exact: true });
    const finish = region.getByRole('button', { name: `Finish slot 1 on ${LOOP_TRACK_NAME}`, exact: true });
    await region
        .getByRole('button', { name: `New slot, row 1 on ${LOOP_TRACK_NAME}`, exact: true })
        .first()
        .click();
    await record.click();
    await expect(region.getByText('Recording', { exact: true })).toBeVisible();
    const baseMarkerEnd = await page.evaluate(() => {
        const witness = (window as WitnessWindow).__firstPassWitness;
        const input = (window as MarkerInputWindow).__loopStationMarkerInput;
        if (!witness || !input) {
            throw new Error('Missing browser stereo fixture');
        }
        const frame = witness.outputFrames() + Math.round(0.48 * witness.rate);
        input.schedule([{ frame, left: 0.36, right: -0.3 }]);
        return frame + Math.round(0.85 * witness.rate);
    });
    await waitForWitnessFrame(page, baseMarkerEnd);
    await finish.click();
    const base = await readWitnessLaunch(page, 0);
    await waitForWitnessFrame(page, base.frame + base.frames);
    expect(base.channels).toBe(2);

    const more = region.getByRole('button', { name: `More actions for slot 1 on ${LOOP_TRACK_NAME}`, exact: true });
    await more.click();
    const feedback = page.getByRole('slider', { name: /Overdub feedback.*slot 1/ });
    await feedback.press('Home');
    for (let percent = 0; percent < 50; percent += 10) {
        await feedback.press('PageUp');
    }
    await expect(feedback).toHaveAttribute('aria-valuetext', '50%');
    // The key now states the lowered feedback in its name.
    await region
        .getByRole('button', {
            name: `More actions for slot 1 on ${LOOP_TRACK_NAME}, overdub feedback 50%`,
            exact: true,
        })
        .click();
    await expect(feedback).toHaveCount(0);
    await page.getByTestId('transport-play').click();
    await expect
        .poll(() =>
            page.evaluate(async () => {
                const { transportStore }: typeof import('../../src/modules/Transport/stores') =
                    await import('/src/modules/Transport/stores/index.ts');
                return transportStore.value?.isPlaying;
            })
        )
        .toBe(true);

    const start = await page.evaluate(({ frame, frames }) => {
        const witness = (window as WitnessWindow).__firstPassWitness;
        if (!witness) {
            throw new Error('Missing production monitor output');
        }
        const nextPass = Math.floor((witness.outputFrames() - frame) / frames) + 1;
        return frame + nextPass * frames + Math.round(frames / 4) + witness.offsetFrames;
    }, base);
    await waitForWitnessFrame(page, start);
    await record.click();
    await expect(region.getByText('Dubbing', { exact: true })).toBeVisible();
    const admittedCapture = await waitForAdmittedStereoOverdub(page);
    const markerAdmission = { ...base, admittedCapture };

    const program = await page.evaluate(({ frame, frames, admittedCapture }) => {
        const witness = (window as WitnessWindow).__firstPassWitness;
        const input = (window as MarkerInputWindow).__loopStationMarkerInput;
        const overdub = witness?.captures[1];
        if (!witness || !input || !overdub) {
            throw new Error('Missing browser stereo overdub fixture');
        }
        overdub.holdPublicationInFlight(admittedCapture);
        const compensation = witness.offsetFrames;
        const alignedStart = admittedCapture.frame - compensation;
        const firstFull = frame + (Math.floor((alignedStart - frame) / frames) + 1) * frames;
        const markers = [
            { frame: firstFull + compensation + Math.round(compensation / 4), left: -0.31, right: 0.2 },
            { frame: firstFull + frames + compensation + Math.round(frames * 0.37), left: 0.27, right: 0.19 },
            { frame: firstFull + 2 * frames + compensation + Math.round(frames * 0.63), left: -0.11, right: 0.23 },
        ];
        input.schedule(markers);
        return { compensation, firstFull, markers };
    }, markerAdmission);
    await waitForWitnessFrame(page, program.firstFull + 4 * base.frames);
    await expect(region.getByText('Dubbing', { exact: true })).toBeVisible();
    await expect(region.getByText('1 layer', { exact: true })).toBeVisible();

    const measured = await page.evaluate(
        ({ base, program, captureFrame }) => {
            const witness = (window as WitnessWindow).__firstPassWitness;
            const tap = witness?.shared;
            const firstCapture = witness?.captures[0]?.readFrames();
            if (!witness || !firstCapture || !tap) {
                throw new Error('Missing sample-indexed stereo input or output');
            }
            const { pcm, stamps } = tap;
            const capacity = stamps.length - 1;
            function read(frame: number, lane: 0 | 1 | 2 | 3 | 4 | 5): number {
                const slot = frame % capacity;
                if (stamps[slot + 1] !== frame + 1) {
                    throw new Error(`Missing rendered sample at frame ${frame}`);
                }
                return pcm[slot * 6 + lane];
            }

            const { firstFull, compensation, markers } = program;
            const period = base.frames;
            const observed = markers.map(({ frame, left, right }, pass) => {
                let onset: number | undefined;
                for (let candidate = frame; candidate < frame + Math.round(0.1 * witness.rate); candidate++) {
                    if (Math.abs(read(candidate, 2) - left) < 0.02 && Math.abs(read(candidate, 3) - right) < 0.02) {
                        onset = candidate;
                        break;
                    }
                }
                if (onset === undefined) {
                    throw new Error(`Stereo marker ${pass + 1} never reached the real recorder`);
                }
                const phase = onset - compensation - (firstFull + pass * period);
                const nextOutput = firstFull + (pass + 1) * period + phase;
                return { phase, onset, nextOutput, reference: [read(frame + 256, 4), read(frame + 256, 5)] };
            });
            const channelResults = ([0, 1] as const).map((channel) => {
                const input = channel === 0 ? 2 : 3;
                let dryPeak = 0;
                let gain = 0;
                for (let phase = 0; phase < period; phase++) {
                    const original = read(base.frame + phase, channel);
                    if (Math.abs(original) <= dryPeak) {
                        continue;
                    }
                    const raw = read(firstCapture.frame + compensation + phase, input);
                    if (Math.abs(raw) > 0.1) {
                        gain = original / raw;
                        dryPeak = Math.abs(original);
                    }
                }

                const errors = [0, 0, 0];
                const audiblePeaks = [0, 0, 0];
                const fade = Math.floor(0.003 * witness.rate);
                for (let phase = 0; phase < period; phase++) {
                    let expected = read(base.frame + phase, channel);
                    const taper = Math.min(1, Math.min(phase, period - 1 - phase) / fade);
                    for (let pass = 0; pass < 3; pass++) {
                        const captured = firstFull + pass * period + phase + compensation;
                        const actual = read(captured + period - compensation, channel);
                        expected = expected * 0.5 + read(captured, input) * taper * gain;
                        errors[pass] = Math.max(errors[pass], Math.abs(actual - expected));
                        audiblePeaks[pass] = Math.max(audiblePeaks[pass], Math.abs(actual));
                    }
                }
                return { dryPeak, gain, errors, audiblePeaks };
            });
            return {
                rate: witness.rate,
                observed,
                channelResults,
                previewReports: witness.previewReports,
                captureFrame,
            };
        },
        { base, program, captureFrame: admittedCapture.frame }
    );
    await testInfo.attach('measured-ongoing-loop-overdubs', {
        body: JSON.stringify({ base, program, measured }, null, 2),
        contentType: 'application/json',
    });
    expect(measured.observed[0]?.phase).toBeLessThan(program.compensation);
    for (const [index, marker] of program.markers.entries()) {
        expect(measured.observed[index]?.phase).toBeGreaterThan(0);
        expect(measured.observed[index]?.phase).toBeLessThan(base.frames);
        expect(measured.observed[index]?.reference[0]).toBeCloseTo(marker.left, 5);
        expect(measured.observed[index]?.reference[1]).toBeCloseTo(marker.right, 5);
    }
    for (const channel of measured.channelResults) {
        expect(channel.dryPeak).toBeGreaterThan(0.1);
        expect(channel.errors, 'The next three recurrences must already contain the live stereo mix').toEqual([
            expect.closeTo(0, 5),
            expect.closeTo(0, 5),
            expect.closeTo(0, 5),
        ]);
    }
    const preview = measured.previewReports[0];
    expect(measured.previewReports).toHaveLength(1);
    expect(preview).toMatchObject({ type: 'ready', frameBudget: base.frames - program.compensation });
    expect(preview.renderFrame).toBeLessThan(measured.captureFrame);
    expect(preview.reserve).toBeLessThan(base.frames - program.compensation);
    await finish.click();
    await expect(region.getByText('Playing', { exact: true })).toBeVisible();
});
