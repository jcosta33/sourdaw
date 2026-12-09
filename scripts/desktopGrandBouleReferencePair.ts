import { measureReferencePhase } from './desktopGrandBouleAuditionEvidence.ts';

const SAMPLE_RATE = 48000;
const SCORE_FRAMES = 98304;
const EDGE_FRAMES = 4800;
const MAX_FRAMES = SAMPLE_RATE * 16;
const MAX_BLOCKS = 8192;
const NANOS_PER_FRAME = 1e9 / SAMPLE_RATE;
const PHASE_LIMIT = 0.25;
const EVENT_EDGE_NS = 100_000_000;
const ALIGNMENT_TOLERANCE_NS = 2_000_000;
const MAX_ONSET_DELAY_NS = 150_000_000;
const CALIBRATION_FRAMES = 2400;
const REFERENCE_FLOOR = 0.01;
const SIGNATURE_TOLERANCE = 0.25;
const REFERENCE_HZ = 220;
const HEADER_BYTES = 20;
const BLOCK_BYTES = 24;
export const MAX_REFERENCE_CAPTURE_BYTES = HEADER_BYTES + MAX_BLOCKS * BLOCK_BYTES + MAX_FRAMES * 4;

type BlockCount = { frames: number; callbacks: number };
type Capture = {
    pcm: Buffer;
    firstNs: number;
    sampleFrames: number;
    blocks: BlockCount[];
    timestampGaps: number;
    omitted: number;
};
type Excursion = { hostNs: number; radians: number };
type StreamSummary = Omit<Capture, 'pcm'> & { lastNs: number; excursions: Excursion[] };
type Alignment = {
    sourceOnsetNs: number;
    inputOnsetNs: number;
    inputDelayNs: number;
    onsetCorrelation: number;
};
type PairReading = {
    status: 'inconclusive' | 'reference-continuous' | 'matching-phase-breaks' | 'input-only-phase-break';
    reason:
        | 'records-incomplete'
        | 'clock-or-window-invalid'
        | 'onset-unavailable'
        | 'tone-unavailable'
        | 'events-disagree'
        | null;
    alignment: Alignment | null;
    scoredWindow: { sourceStartNs: number; durationFrames: number } | null;
    source: StreamSummary | null;
    input: StreamSummary | null;
};

function relativeHostNs(current: bigint, origin: bigint): number {
    return Number(current - origin);
}

function readCapture(data: Buffer, origin: bigint): Capture | null {
    if (
        data.length < HEADER_BYTES ||
        data.length > MAX_REFERENCE_CAPTURE_BYTES ||
        data.readUInt32LE(0) !== 0x31574247 ||
        data.readUInt32LE(4) !== SAMPLE_RATE
    ) {
        return null;
    }
    const count = data.readUInt32LE(8);
    const sampleFrames = data.readUInt32LE(12);
    const omitted = data.readUInt32LE(16);
    const pcmOffset = HEADER_BYTES + BLOCK_BYTES * count;
    if (
        count === 0 ||
        count > MAX_BLOCKS ||
        sampleFrames === 0 ||
        sampleFrames > MAX_FRAMES ||
        data.length !== pcmOffset + sampleFrames * 4
    ) {
        return null;
    }

    let frames = 0;
    let timestampGaps = 0;
    let previousHostNs: number | undefined;
    let sampleEnd: number | undefined;
    const firstNs = relativeHostNs(data.readBigUInt64LE(HEADER_BYTES), origin);
    const histogram = new Map<number, number>();
    for (let index = 0; index < count; index++) {
        const offset = HEADER_BYTES + index * BLOCK_BYTES;
        const hostNs = relativeHostNs(data.readBigUInt64LE(offset), origin);
        const sampleTime = data.readDoubleLE(offset + 8);
        const period = data.readUInt32LE(offset + 16);
        if (
            !Number.isSafeInteger(hostNs) ||
            !Number.isFinite(sampleTime) ||
            period === 0 ||
            data.readUInt32LE(offset + 20) !== 0 ||
            frames + period > sampleFrames
        ) {
            return null;
        }
        if (
            (previousHostNs !== undefined && hostNs <= previousHostNs) ||
            (sampleEnd !== undefined && Math.abs(sampleTime - sampleEnd) > 0.5) ||
            Math.abs(hostNs - firstNs - frames * NANOS_PER_FRAME) > 1_000_000
        ) {
            timestampGaps++;
        }
        previousHostNs = hostNs;
        sampleEnd = sampleTime + period;
        frames += period;
        histogram.set(period, (histogram.get(period) ?? 0) + 1);
    }
    if (frames !== sampleFrames) {
        return null;
    }
    const blocks = [...histogram.entries()].map(([frames, callbacks]) => ({ frames, callbacks }));
    return { pcm: data.subarray(pcmOffset), firstNs, sampleFrames, blocks, timestampGaps, omitted };
}

function summarize({ firstNs, sampleFrames, blocks, timestampGaps, omitted }: Capture): StreamSummary {
    return {
        firstNs,
        sampleFrames,
        blocks,
        timestampGaps,
        omitted,
        lastNs: firstNs + sampleFrames * NANOS_PER_FRAME,
        excursions: [],
    };
}

function wrappedPhase(radians: number): number {
    return Math.atan2(Math.sin(radians), Math.cos(radians));
}

function matchesCallback(event: Excursion, stream: Capture): boolean {
    return stream.blocks.some(
        ({ frames }) =>
            Math.abs(wrappedPhase(event.radians - (2 * Math.PI * REFERENCE_HZ * frames) / SAMPLE_RATE)) <=
            SIGNATURE_TOLERANCE
    );
}

function toneOnset(stream: Capture): number | null {
    for (let i = 0; i + CALIBRATION_FRAMES <= stream.sampleFrames; i++) {
        const sample = stream.pcm.readFloatLE(i * 4);
        if (!Number.isFinite(sample)) {
            return null;
        }
        if (Math.abs(sample) > REFERENCE_FLOOR) {
            return i >= CALIBRATION_FRAMES ? i : null;
        }
    }
    return null;
}

function alignReference(source: Capture, input: Capture): Alignment | null {
    const sourceOnset = toneOnset(source);
    const inputOnset = toneOnset(input);
    if (sourceOnset === null || inputOnset === null) {
        return null;
    }
    const sourceOnsetNs = source.firstNs + sourceOnset * NANOS_PER_FRAME;
    const inputOnsetNs = input.firstNs + inputOnset * NANOS_PER_FRAME;
    const inputDelayNs = inputOnsetNs - sourceOnsetNs;
    if (inputDelayNs < -ALIGNMENT_TOLERANCE_NS || inputDelayNs > MAX_ONSET_DELAY_NS) {
        return null;
    }

    let product = 0;
    let sourceEnergy = 0;
    let inputEnergy = 0;
    for (let i = 0; i < CALIBRATION_FRAMES; i++) {
        const beforeOutput = source.pcm.readFloatLE((sourceOnset + i) * 4);
        const atInput = input.pcm.readFloatLE((inputOnset + i) * 4);
        product += beforeOutput * atInput;
        sourceEnergy += beforeOutput * beforeOutput;
        inputEnergy += atInput * atInput;
    }
    const onsetCorrelation = product / Math.sqrt(sourceEnergy * inputEnergy);
    if (!Number.isFinite(onsetCorrelation) || onsetCorrelation < 0.99) {
        return null;
    }
    return { sourceOnsetNs, inputOnsetNs, inputDelayNs, onsetCorrelation };
}

function referenceExcursions(stream: Capture, scoreStart: number): Excursion[] | null {
    const firstFrame = Math.ceil((scoreStart - stream.firstNs) / NANOS_PER_FRAME);
    if (firstFrame < 0 || firstFrame + SCORE_FRAMES > stream.sampleFrames) {
        return null;
    }
    const values = Array.from({ length: SCORE_FRAMES }, (_, index) => stream.pcm.readFloatLE((firstFrame + index) * 4));
    const observation = measureReferencePhase({
        firstFrame,
        endFrame: firstFrame + SCORE_FRAMES,
        sampleRate: SAMPLE_RATE,
        values,
    });
    if (!observation || observation.windows.some((window) => window.amplitude < REFERENCE_FLOOR)) {
        return null;
    }
    let previous = observation.windows[0];
    const excursions = [];
    for (const window of observation.windows.slice(1)) {
        if (!previous) {
            return null;
        }
        const delta = window.phaseRadians - previous.phaseRadians;
        const radians = wrappedPhase(delta);
        if (Math.abs(radians) > PHASE_LIMIT) {
            excursions.push({ hostNs: stream.firstNs + window.firstFrame * NANOS_PER_FRAME, radians });
        }
        previous = window;
    }
    return excursions;
}

export function compareGrandBouleReferencePair(sourceBytes: Buffer, inputBytes: Buffer): PairReading {
    const incomplete: PairReading = {
        status: 'inconclusive',
        reason: 'records-incomplete',
        alignment: null,
        scoredWindow: null,
        source: null,
        input: null,
    };
    if (sourceBytes.length < HEADER_BYTES + BLOCK_BYTES || inputBytes.length < HEADER_BYTES + BLOCK_BYTES) {
        return incomplete;
    }
    const origin = sourceBytes.readBigUInt64LE(HEADER_BYTES);
    const source = readCapture(sourceBytes, origin);
    const input = readCapture(inputBytes, origin);
    if (!source || !input) {
        return incomplete;
    }
    const sourceSummary = summarize(source);
    const inputSummary = summarize(input);
    const result: PairReading = { ...incomplete, source: sourceSummary, input: inputSummary };
    if (source.omitted || input.omitted || source.timestampGaps || input.timestampGaps) {
        return { ...result, reason: 'clock-or-window-invalid' };
    }
    const alignment = alignReference(source, input);
    if (!alignment) {
        return { ...result, reason: 'onset-unavailable' };
    }
    const { inputDelayNs } = alignment;
    const end = Math.min(sourceSummary.lastNs, inputSummary.lastNs - inputDelayNs) - EDGE_FRAMES * NANOS_PER_FRAME;
    const start = end - SCORE_FRAMES * NANOS_PER_FRAME - NANOS_PER_FRAME;
    const afterCalibration = alignment.sourceOnsetNs + CALIBRATION_FRAMES * NANOS_PER_FRAME;
    if (start <= afterCalibration) {
        return { ...result, alignment, reason: 'clock-or-window-invalid' };
    }
    const sourceEvents = referenceExcursions(source, start);
    const inputEvents = referenceExcursions(input, start + inputDelayNs);
    if (!sourceEvents || !inputEvents) {
        return { ...result, alignment, reason: 'tone-unavailable' };
    }
    const measured = {
        alignment,
        scoredWindow: { sourceStartNs: start, durationFrames: SCORE_FRAMES },
        source: { ...sourceSummary, excursions: sourceEvents },
        input: { ...inputSummary, excursions: inputEvents },
    };
    if (sourceEvents.length === 0 && inputEvents.length === 0) {
        return { ...measured, status: 'reference-continuous', reason: null };
    }
    if (sourceEvents.length === 0 && inputEvents.length === 1) {
        const [event] = inputEvents;
        if (
            event &&
            matchesCallback(event, input) &&
            event.hostNs - inputDelayNs >= start + EVENT_EDGE_NS &&
            event.hostNs - inputDelayNs <= end - EVENT_EDGE_NS
        ) {
            return { ...measured, status: 'input-only-phase-break', reason: null };
        }
    }
    const [sourceEvent] = sourceEvents;
    const [inputEvent] = inputEvents;
    if (
        sourceEvents.length === 1 &&
        inputEvents.length === 1 &&
        sourceEvent &&
        inputEvent &&
        sourceEvent.hostNs >= start + EVENT_EDGE_NS &&
        sourceEvent.hostNs <= end - EVENT_EDGE_NS &&
        Math.abs(inputEvent.hostNs - inputDelayNs - sourceEvent.hostNs) <= ALIGNMENT_TOLERANCE_NS &&
        matchesCallback(sourceEvent, source) &&
        Math.abs(wrappedPhase(inputEvent.radians - sourceEvent.radians)) <= SIGNATURE_TOLERANCE
    ) {
        return { ...measured, status: 'matching-phase-breaks', reason: null };
    }
    return { ...measured, status: 'inconclusive', reason: 'events-disagree' };
}
