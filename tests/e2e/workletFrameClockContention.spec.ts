import { expect, test } from './e2eTest';

// Chrome leaves AudioWorkletGlobalScope.currentFrame on the previous quantum when the main thread
// holds the graph lock as the render thread tries to refresh it. This drives that contention with a
// real AudioContext and checks the production frame clock against an independent frame reference:
// an a-rate AudioParam ramp, which the render thread computes from its own frame count.

const QUANTUM_FRAMES = 128;
const RECORD_CAPACITY = 4096;
const RECORD_WIDTH = 3;
const PHASE_SCALE = 2 ** 22;
const PHASE_FRAMES = PHASE_SCALE / 2;
const PHASE_LOOKAHEAD_FRAMES = 4096;
const CONTENTION_MS = 3000;

type ProbeRecord = { observedFrame: number; frame: number; phaseFrame: number | null };

const WORKLET_SOURCE = (frameClockUrl: string) => `
import { advanceWorkletFrameClock, createWorkletFrameClock } from '${frameClockUrl}';

class FrameClockContentionProbe extends AudioWorkletProcessor {
    static get parameterDescriptors() {
        return [{ name: 'phase', defaultValue: 0, automationRate: 'a-rate' }];
    }

    constructor({ processorOptions: { phaseStart } }) {
        super();
        this.phaseStart = phaseStart;
        this.clock = createWorkletFrameClock();
        this.records = new Float64Array(${String(RECORD_CAPACITY * RECORD_WIDTH)});
        this.count = 0;
        this.port.onmessage = () => {
            this.port.postMessage(this.records.slice(0, this.count * ${String(RECORD_WIDTH)}));
        };
    }

    process(inputs, [[output]], { phase }) {
        const observedFrame = currentFrame;
        const frame = advanceWorkletFrameClock(this.clock, observedFrame, output.length);
        if (this.count === ${String(RECORD_CAPACITY)}) {
            return true;
        }
        const last = output.length - 1;
        const first = Math.round(phase[0] * ${String(PHASE_SCALE)});
        const end = Math.round(phase[last] * ${String(PHASE_SCALE)});
        const inRamp = phase.length === output.length && phase[0] > 0 && phase[last] < 0.5 && end === first + last;
        const offset = this.count * ${String(RECORD_WIDTH)};
        this.records[offset] = observedFrame;
        this.records[offset + 1] = frame;
        this.records[offset + 2] = inRamp ? first + this.phaseStart : -1;
        this.count++;
        return true;
    }
}

registerProcessor('frame-clock-contention-probe', FrameClockContentionProbe);
`;

test('the worklet frame clock dates every quantum on the render clock while the main thread holds the graph lock', async ({
    page,
}, testInfo) => {
    const baseUrl = testInfo.project.use.baseURL;
    if (typeof baseUrl !== 'string') {
        throw new TypeError('The frame clock probe requires the configured E2E origin');
    }
    const probeUrl = new URL('/__worklet-frame-clock-contention-probe__.html', baseUrl).href;
    await page.route(probeUrl, (route) =>
        route.fulfill({
            status: 200,
            contentType: 'text/html',
            body: '<!doctype html><meta charset="utf-8"><title>worklet frame clock contention probe</title>',
        })
    );
    await page.goto(probeUrl);

    const flat = await page.evaluate(
        async ({ workletSource, quantumFrames, phaseFrames, lookahead, contentionMs }) => {
            const context = new AudioContext();
            await context.resume();
            const moduleUrl = URL.createObjectURL(new Blob([workletSource], { type: 'text/javascript' }));
            try {
                await context.audioWorklet.addModule(moduleUrl);
            } finally {
                URL.revokeObjectURL(moduleUrl);
            }
            const rate = context.sampleRate;
            const phaseStart = Math.ceil((context.currentTime * rate) / quantumFrames) * quantumFrames + lookahead;
            const probe = new AudioWorkletNode(context, 'frame-clock-contention-probe', {
                numberOfInputs: 0,
                numberOfOutputs: 1,
                outputChannelCount: [1],
                processorOptions: { phaseStart },
            });
            const phase = probe.parameters.get('phase');
            if (!phase) {
                throw new Error('The probe exposes no phase parameter');
            }
            phase.setValueAtTime(0, phaseStart / rate);
            phase.linearRampToValueAtTime(0.5, (phaseStart + phaseFrames) / rate);
            const silentPull = context.createGain();
            silentPull.gain.value = 0;
            probe.connect(silentPull).connect(context.destination);

            // Contend only once the probe runs inside the ramp, so its first call is uncontended.
            const rampStarted = Promise.withResolvers<void>();
            const poll = setInterval(() => {
                if (context.currentTime * rate > phaseStart + 4 * quantumFrames) {
                    clearInterval(poll);
                    rampStarted.resolve();
                }
            }, 10);
            await rampStarted.promise;

            const source = context.createGain();
            const target = context.createGain();
            const until = performance.now() + contentionMs;
            while (performance.now() < until) {
                source.connect(target);
                source.disconnect(target);
            }

            const records = Promise.withResolvers<Float64Array>();
            probe.port.onmessage = ({ data }: MessageEvent<Float64Array>) => records.resolve(data);
            probe.port.postMessage('report');
            const result = Array.from(await records.promise);
            await context.close();
            return result;
        },
        {
            workletSource: WORKLET_SOURCE(new URL('/src/infra/audioWorklet/workletFrameClock.ts', baseUrl).href),
            quantumFrames: QUANTUM_FRAMES,
            phaseFrames: PHASE_FRAMES,
            lookahead: PHASE_LOOKAHEAD_FRAMES,
            contentionMs: CONTENTION_MS,
        }
    );

    const records: ProbeRecord[] = [];
    for (let offset = 0; offset + RECORD_WIDTH <= flat.length; offset += RECORD_WIDTH) {
        const phaseFrame = flat[offset + 2] ?? -1;
        records.push({
            observedFrame: flat[offset] ?? -1,
            frame: flat[offset + 1] ?? -1,
            phaseFrame: phaseFrame < 0 ? null : phaseFrame,
        });
    }
    await testInfo.attach('probe-records.json', {
        body: JSON.stringify(records),
        contentType: 'application/json',
    });

    const repeatsInRamp = records.filter(
        (record, index) => record.phaseFrame !== null && record.observedFrame === records[index - 1]?.observedFrame
    );
    // A processor's first call carries its start offset, which the clock takes as observed by design.
    const steps = records.slice(2).map((record, index) => record.frame - (records[index + 1]?.frame ?? 0));
    const datedAgainstRamp = records.filter((record) => record.phaseFrame !== null);
    const misdated = datedAgainstRamp.filter((record) => record.frame !== record.phaseFrame);

    expect(records.length, 'quanta the probe recorded').toBeGreaterThan(1000);
    expect(repeatsInRamp.length, 'ramp-dated quanta whose raw currentFrame repeated the previous call').toBeGreaterThan(
        0
    );
    expect(datedAgainstRamp.length, 'quanta the phase ramp dated').toBeGreaterThan(1000);
    expect(misdated.slice(0, 5), 'quanta whose corrected frame missed the phase ramp').toEqual([]);
    expect(
        steps.filter((step) => step !== QUANTUM_FRAMES),
        'corrected frame steps other than one quantum'
    ).toEqual([]);
});
