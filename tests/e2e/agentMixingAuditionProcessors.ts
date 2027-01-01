const PHASE_PROCESSOR_SOURCE = `
const PHASE_SCALE = 2 ** 22;
const PHASE_PARAMETERS = [{ name: 'phase', defaultValue: 0, automationRate: 'a-rate' }];
function phaseOffset(phase, length) {
    if (phase.length !== length || length !== 128 || phase[length - 1] >= 0.5) {
        return null;
    }
    const first = Math.round(phase[0] * PHASE_SCALE);
    for (let i = 0; i < length; i++) {
        if (Math.round(phase[i] * PHASE_SCALE) !== first + i) {
            return null;
        }
    }
    return first;
}
function phaseDate(probe, phase, length, frame) {
    const start = probe.phaseStart;
    if (!Number.isSafeInteger(start) || probe.phaseBroken) {
        return null;
    }
    const offset = phaseOffset(phase, length);
    const date = offset === null ? null : start + offset;
    if (!probe.phaseAdmitted && offset === 128 && probe.previousNative === start &&
        probe.previousRaw === start && probe.previousFrame === start &&
        currentFrame === start + 128 && frame === currentFrame) {
        probe.phaseAdmitted = true;
    }
    if (probe.phaseAdmitted && (date === null || date % 128 !== 0 ||
        (probe.previousNative !== null && date !== probe.previousNative + 128))) {
        probe.phaseAdmitted = false;
        probe.phaseBroken = true;
    }
    probe.previousRaw = currentFrame;
    probe.previousFrame = frame;
    probe.previousNative = date;
    return probe.phaseAdmitted ? date : null;
}`;

const ONSET_PROCESSOR_SOURCE = `class AuditionOnset extends AudioWorkletProcessor {
    static get parameterDescriptors() { return PHASE_PARAMETERS; }
    ordinal = 0;
    previousNative = null;
    history = new Float64Array(512 * 7);
    historyCount = 0;
    afterCrossing = 0;
    clock = createWorkletFrameClock();
    ready = false;
    found = false;
    constructor(options) {
        super();
        this.threshold = options.processorOptions.threshold;
        this.phaseStart = options.processorOptions.phaseStart;
        this.capture = options.processorOptions.capture === true;
        this.port.onmessage = (event) => {
            if (event.data.flush) {
                this.port.postMessage({ flushed: true, rows: Array.from(this.history), count: this.historyCount, threshold: this.threshold });
            }
        };
    }
    process(inputs, [[output]], { phase }) {
        const frame = advanceWorkletFrameClock(this.clock, currentFrame, output.length);
        // The live source is connected after the clock has seen a silent quantum.
        if (!this.ready) {
            this.ready = true;
            this.port.postMessage({ ready: true });
        }
        const samples = inputs[0]?.[0] ?? [];
        const native = phaseDate(this, phase, output.length, frame);
        if (this.capture && (!this.found || this.afterCrossing++ < 2)) {
            let first = -1;
            let crossing = -1;
            for (let i = 0; i < samples.length; i++) {
                if (first < 0 && samples[i] !== 0) {
                    first = i;
                }
                if (crossing < 0 && Math.abs(samples[i]) >= this.threshold) {
                    crossing = i;
                }
            }
            const offset = (this.historyCount++ % 512) * 7;
            this.history[offset] = this.ordinal;
            this.history[offset + 1] = currentFrame;
            this.history[offset + 2] = frame;
            this.history[offset + 3] = native ?? -1;
            this.history[offset + 4] = samples.length;
            this.history[offset + 5] = first;
            this.history[offset + 6] = crossing;
        }
        this.ordinal++;
        // The first sample of the source's raw output at the threshold is the frame it sounded.
        if (this.found) {
            return true;
        }
        for (let index = 0; index < samples.length; index++) {
            if (Math.abs(samples[index]) >= this.threshold) {
                this.found = true;
                this.port.postMessage({
                    onsetFrame: frame + index,
                    onsetCrossing: { native, index, length: samples.length, threshold: this.threshold },
                });
                break;
            }
        }
        return true;
    }
} registerProcessor('measured-audition-onset', AuditionOnset);`;

const TAP_PROCESSOR_SOURCE = `class AuditionTap extends AudioWorkletProcessor {
    static get parameterDescriptors() { return PHASE_PARAMETERS; }
    clock = createWorkletFrameClock();
    ordinal = 0;
    previousNative = null;
    constructor(options) {
        super();
        this.phaseStart = options.processorOptions?.phaseStart;
    }
    process(inputs, [[output]], { phase }) {
        const frame = advanceWorkletFrameClock(this.clock, currentFrame, output.length);
        const clock = { ordinal: this.ordinal++, raw: currentFrame, native: phaseDate(this, phase, output.length, frame), length: output.length };
        this.port.postMessage({ frame, clock, selected: Array.from(inputs[0]?.[0] ?? []), upstream: Array.from(inputs[1]?.[0] ?? []) });
        return true;
    }
} registerProcessor('measured-audition-tap', AuditionTap);`;

export function auditionProcessorSource(pageUrl: string): string {
    const clockUrl = new URL('/src/infra/audioWorklet/workletFrameClock.ts', pageUrl).href;
    return [
        `import { advanceWorkletFrameClock, createWorkletFrameClock } from ${JSON.stringify(clockUrl)};`,
        PHASE_PROCESSOR_SOURCE,
        ONSET_PROCESSOR_SOURCE,
        TAP_PROCESSOR_SOURCE,
    ].join('\n');
}
