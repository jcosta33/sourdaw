import { amplitudeToDb } from './dsp';
import { fft } from './fft';

export const FRAME_SIZE = 2048;
export const IMAGE_HEIGHT = 400;
const MAX_IMAGE_WIDTH = 1600;
const MIN_HOP = 256;
const MIN_FREQUENCY_HZ = 20;
export const MIN_DB = -120;
export const MAX_DB = 0;
/** The difference image saturates at this many dB of disagreement. */
export const DIFFERENCE_MAX_DB = 30;

export type Spectrogram = {
    width: number;
    height: number;
    hop: number;
    /** Row-major dBFS, row 0 is the highest frequency. */
    db: Float32Array;
};

/** Smallest hop (at least 256) that keeps the image within 1600 columns. */
export function chooseHop(length: number): number {
    return Math.max(MIN_HOP, Math.ceil(Math.max(0, length - FRAME_SIZE) / (MAX_IMAGE_WIDTH - 1)));
}

export function hannWindow(): Float64Array {
    return Float64Array.from({ length: FRAME_SIZE }, (_, n) => 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / FRAME_SIZE));
}

/** Fractional FFT bin of every image row, top row highest, spaced logarithmically. */
function rowBins(sampleRate: number): Float64Array {
    const nyquist = sampleRate / 2;
    if (nyquist <= MIN_FREQUENCY_HZ) {
        throw new Error(`Sample rate ${sampleRate} is too low for a spectrogram.`);
    }
    return Float64Array.from({ length: IMAGE_HEIGHT }, (_, row) => {
        const position = (IMAGE_HEIGHT - 1 - row) / (IMAGE_HEIGHT - 1);
        const frequency = MIN_FREQUENCY_HZ * (nyquist / MIN_FREQUENCY_HZ) ** position;
        return (frequency * FRAME_SIZE) / sampleRate;
    });
}

export function computeSpectrogram(signal: Float32Array, sampleRate: number, hop: number): Spectrogram {
    const width = signal.length > FRAME_SIZE ? Math.floor((signal.length - FRAME_SIZE) / hop) + 1 : 1;
    const window = hannWindow();
    // A full-scale sine peaks at amplitude * sum(window) / 2 in its bin.
    const scale = 2 / window.reduce((sum, value) => sum + value, 0);
    const bins = rowBins(sampleRate);
    const db = new Float32Array(width * IMAGE_HEIGHT);
    const real = new Float64Array(FRAME_SIZE);
    const imag = new Float64Array(FRAME_SIZE);
    const levels = new Float64Array(FRAME_SIZE / 2 + 1);
    for (let column = 0; column < width; column++) {
        const start = column * hop;
        for (let n = 0; n < FRAME_SIZE; n++) {
            real[n] = (signal[start + n] ?? 0) * window[n]!;
            imag[n] = 0;
        }
        fft(real, imag);
        for (let bin = 0; bin < levels.length; bin++) {
            levels[bin] = amplitudeToDb(Math.hypot(real[bin]!, imag[bin]!) * scale);
        }
        for (let row = 0; row < IMAGE_HEIGHT; row++) {
            const lower = Math.min(Math.floor(bins[row]!), levels.length - 2);
            const fraction = bins[row]! - lower;
            const value = levels[lower]! * (1 - fraction) + levels[lower + 1]! * fraction;
            db[row * width + column] = Math.max(MIN_DB, Math.min(MAX_DB, value));
        }
    }
    return { width, height: IMAGE_HEIGHT, hop, db };
}

/** Five-stop viridis-like ramp, dark purple to yellow. */
const STOPS: readonly (readonly [number, number, number])[] = [
    [68, 1, 84],
    [59, 82, 139],
    [33, 144, 141],
    [93, 200, 99],
    [253, 231, 37],
];

export function colorAt(fraction: number): [number, number, number] {
    const clamped = Math.max(0, Math.min(1, fraction));
    const scaled = clamped * (STOPS.length - 1);
    const lower = Math.min(Math.floor(scaled), STOPS.length - 2);
    const mix = scaled - lower;
    const from = STOPS[lower]!;
    const to = STOPS[lower + 1]!;
    const blend = (channel: number) => Math.round(from[channel]! * (1 - mix) + to[channel]! * mix);
    return [blend(0), blend(1), blend(2)];
}

function paint(values: Float32Array, toFraction: (value: number) => number): Uint8Array {
    const rgb = new Uint8Array(values.length * 3);
    for (const [index, value] of values.entries()) {
        rgb.set(colorAt(toFraction(value)), index * 3);
    }
    return rgb;
}

export function renderSpectrogram(spectrogram: Spectrogram): Uint8Array {
    return paint(spectrogram.db, (value) => (value - MIN_DB) / (MAX_DB - MIN_DB));
}

/** |capture - reference| per cell, 0 to 30 dB. Both must share dimensions. */
export function renderDifference(capture: Spectrogram, reference: Spectrogram): Uint8Array {
    if (capture.width !== reference.width || capture.height !== reference.height) {
        throw new Error('Spectrograms must share dimensions to be differenced.');
    }
    const difference = Float32Array.from(capture.db, (value, index) => Math.abs(value - reference.db[index]!));
    return paint(difference, (value) => value / DIFFERENCE_MAX_DB);
}
