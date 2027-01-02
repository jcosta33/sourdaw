import { amplitudeToDb, mixToMono, windowedRms, type Channels } from './dsp';
import { fft } from './fft';
import { measureLoudnessMetrics } from './loudnessMetrics';
import { FRAME_SIZE, hannWindow } from './spectrogram';

export type BandName = 'low' | 'mid' | 'high';

export const FREQUENCY_BANDS: Readonly<Record<BandName, readonly [number, number]>> = {
    low: [20, 250],
    mid: [250, 2000],
    high: [2000, 16000],
};

export type AcousticTolerances = {
    integratedLufsDb: number;
    truePeakDb: number;
    perSecondDb: number;
    perBandDb: number;
};

export type BandLevelsDbfs = {
    low: number;
    mid: number;
    high: number;
};

export type AcousticReferenceMeasurement = {
    durationSeconds: number;
    sampleRate: number;
    integratedLufs: number | null;
    truePeakDbtp: number;
    perSecondDbfs: number[];
    perBandDbfs: BandLevelsDbfs;
};

const ROUND_SCALE = 10_000;
const BAND_NAMES: readonly BandName[] = ['low', 'mid', 'high'];
const DURATION_TOLERANCE_SECONDS = 0.005;

function round4(value: number): number {
    return Math.round(value * ROUND_SCALE) / ROUND_SCALE;
}

function assertFiniteMetric(label: string, value: number): number {
    if (!Number.isFinite(value)) {
        throw new Error(`Acoustic measurement produced non-finite ${label}: ${String(value)}`);
    }
    return round4(value);
}

function validateInputAudio(channels: Channels, length: number, sampleRate: number): void {
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
        throw new Error(`Invalid sample rate for acoustic measurement: ${String(sampleRate)}`);
    }
    if (!Number.isInteger(length) || length <= 0) {
        throw new Error(`Invalid sample length for acoustic measurement: ${String(length)}`);
    }
    if (channels.length === 0) {
        throw new Error('Acoustic measurement requires at least one audio channel.');
    }
    for (let channelIndex = 0; channelIndex < channels.length; channelIndex++) {
        const channel = channels[channelIndex]!;
        if (channel.length < length) {
            throw new Error(
                `Channel ${channelIndex} length (${channel.length}) is shorter than expected (${length}).`
            );
        }
        for (let frame = 0; frame < length; frame++) {
            if (!Number.isFinite(channel[frame]!)) {
                throw new Error(`Audio contains non-finite sample at channel ${channelIndex}, frame ${frame}.`);
            }
        }
    }
}

function measurePerSecondDbfs(mono: Float32Array, sampleRate: number): number[] {
    const windowSamples = Math.min(mono.length, Math.max(1, Math.round(sampleRate)));
    const rmsValues = windowedRms(mono, windowSamples, windowSamples);
    const levels: number[] = [];
    for (let index = 0; index < rmsValues.length; index++) {
        levels.push(assertFiniteMetric(`perSecondDbfs[${index}]`, amplitudeToDb(rmsValues[index]!)));
    }
    return levels;
}

function measureBandDbfs(mono: Float32Array, sampleRate: number): BandLevelsDbfs {
    const window = hannWindow();
    let windowPowerSum = 0;
    for (let index = 0; index < FRAME_SIZE; index++) {
        windowPowerSum += window[index]! * window[index]!;
    }
    const hop = FRAME_SIZE / 2;
    const frameCount = mono.length <= FRAME_SIZE ? 1 : Math.floor((mono.length - FRAME_SIZE) / hop) + 1;
    const real = new Float64Array(FRAME_SIZE);
    const imag = new Float64Array(FRAME_SIZE);
    const powerScale = 2 / (FRAME_SIZE * windowPowerSum);
    const bandPowerSums: Record<BandName, number> = { low: 0, mid: 0, high: 0 };

    for (let frameIndex = 0; frameIndex < frameCount; frameIndex++) {
        const start = frameIndex * hop;
        for (let sample = 0; sample < FRAME_SIZE; sample++) {
            real[sample] = (mono[start + sample] ?? 0) * window[sample]!;
            imag[sample] = 0;
        }
        fft(real, imag);
        for (let bin = 1; bin < FRAME_SIZE / 2; bin++) {
            const frequency = (bin * sampleRate) / FRAME_SIZE;
            const binPower = (real[bin]! * real[bin]! + imag[bin]! * imag[bin]!) * powerScale;
            if (frequency >= FREQUENCY_BANDS.low[0] && frequency < FREQUENCY_BANDS.low[1]) {
                bandPowerSums.low += binPower;
            } else if (frequency >= FREQUENCY_BANDS.mid[0] && frequency < FREQUENCY_BANDS.mid[1]) {
                bandPowerSums.mid += binPower;
            } else if (frequency >= FREQUENCY_BANDS.high[0] && frequency <= FREQUENCY_BANDS.high[1]) {
                bandPowerSums.high += binPower;
            }
        }
    }

    return {
        low: assertFiniteMetric('perBandDbfs.low', amplitudeToDb(Math.sqrt(bandPowerSums.low / frameCount))),
        mid: assertFiniteMetric('perBandDbfs.mid', amplitudeToDb(Math.sqrt(bandPowerSums.mid / frameCount))),
        high: assertFiniteMetric('perBandDbfs.high', amplitudeToDb(Math.sqrt(bandPowerSums.high / frameCount))),
    };
}

export function measureAcousticReference(
    channels: Channels,
    length: number,
    sampleRate: number
): AcousticReferenceMeasurement {
    validateInputAudio(channels, length, sampleRate);
    const loudness = measureLoudnessMetrics(channels, length, sampleRate);
    const mono = mixToMono(channels, length);
    const integratedLufs =
        loudness.integratedLufs === null ? null : assertFiniteMetric('integratedLufs', loudness.integratedLufs);
    return {
        durationSeconds: assertFiniteMetric('durationSeconds', length / sampleRate),
        sampleRate,
        integratedLufs,
        truePeakDbtp: assertFiniteMetric('truePeakDbtp', loudness.truePeakDbtp),
        perSecondDbfs: measurePerSecondDbfs(mono, sampleRate),
        perBandDbfs: measureBandDbfs(mono, sampleRate),
    };
}

function assertValidTolerances(tolerances: AcousticTolerances): void {
    const entries: Array<readonly [string, number]> = [
        ['integratedLufsDb', tolerances.integratedLufsDb],
        ['truePeakDb', tolerances.truePeakDb],
        ['perSecondDb', tolerances.perSecondDb],
        ['perBandDb', tolerances.perBandDb],
    ];
    for (const [name, value] of entries) {
        if (!Number.isFinite(value) || value < 0) {
            throw new Error(`Invalid acoustic tolerance ${name}: ${String(value)}`);
        }
    }
}

function checkDelta(failures: string[], metric: string, actual: number, expected: number, tolerance: number): void {
    if (!Number.isFinite(actual) || !Number.isFinite(expected)) {
        failures.push(`${metric}: non-finite value (actual=${String(actual)}, expected=${String(expected)})`);
        return;
    }
    const delta = Math.abs(actual - expected);
    if (delta > tolerance) {
        failures.push(
            `${metric}: actual=${actual.toFixed(4)} expected=${expected.toFixed(4)} ` +
                `delta=${delta.toFixed(4)} > tolerance=${tolerance}`
        );
    }
}

export function compareAcousticMeasurement(
    actual: AcousticReferenceMeasurement,
    expected: AcousticReferenceMeasurement,
    tolerances: AcousticTolerances
): string[] {
    assertValidTolerances(tolerances);
    const failures: string[] = [];

    if (actual.sampleRate !== expected.sampleRate) {
        failures.push(`sampleRate: actual=${actual.sampleRate} expected=${expected.sampleRate}`);
    }
    checkDelta(
        failures,
        'durationSeconds',
        actual.durationSeconds,
        expected.durationSeconds,
        DURATION_TOLERANCE_SECONDS
    );

    if (actual.integratedLufs === null || expected.integratedLufs === null) {
        if (actual.integratedLufs !== expected.integratedLufs) {
            const actualText = String(actual.integratedLufs);
            const expectedText = String(expected.integratedLufs);
            failures.push(`integratedLufs: actual=${actualText} expected=${expectedText}`);
        }
    } else {
        checkDelta(
            failures,
            'integratedLufs',
            actual.integratedLufs,
            expected.integratedLufs,
            tolerances.integratedLufsDb
        );
    }

    checkDelta(failures, 'truePeakDbtp', actual.truePeakDbtp, expected.truePeakDbtp, tolerances.truePeakDb);

    if (actual.perSecondDbfs.length !== expected.perSecondDbfs.length) {
        const aLen = actual.perSecondDbfs.length;
        const eLen = expected.perSecondDbfs.length;
        failures.push(`perSecondDbfs.length: actual=${aLen} expected=${eLen}`);
    } else {
        for (let index = 0; index < expected.perSecondDbfs.length; index++) {
            checkDelta(
                failures,
                `perSecondDbfs[${index}]`,
                actual.perSecondDbfs[index]!,
                expected.perSecondDbfs[index]!,
                tolerances.perSecondDb
            );
        }
    }

    for (const band of BAND_NAMES) {
        checkDelta(
            failures,
            `perBandDbfs.${band}`,
            actual.perBandDbfs[band],
            expected.perBandDbfs[band],
            tolerances.perBandDb
        );
    }

    return failures;
}
