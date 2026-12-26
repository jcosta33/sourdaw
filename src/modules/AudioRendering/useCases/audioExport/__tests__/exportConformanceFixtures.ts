/**
 * Pure helpers for the nightly export-conformance suites.
 *
 * This file must never import a product module as a value: a PR run that collects a gated
 * conformance spec must load no product code. The only product import is the type-only
 * `streamExport` signature, which is erased at runtime. The function itself is reached by the
 * specs and handed to `exportBytes`.
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { vi } from 'vitest';

import type { streamExport as productStreamExport } from '../streamExport';

// ---------------------------------------------------------------------------
// Signal generators
// ---------------------------------------------------------------------------

/** mulberry32: a small seeded PRNG returning uniform values in [0, 1). */
export function createRng(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let value = state;
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
    };
}

export function sine(input: {
    amplitude: number;
    hz: number;
    rate: number;
    frames: number;
    phase?: number;
}): Float32Array {
    const { amplitude, hz, rate, frames, phase = 0 } = input;
    return Float32Array.from(
        { length: frames },
        (_, frame) => amplitude * Math.sin((2 * Math.PI * hz * frame) / rate + phase)
    );
}

export function dc(value: number, frames: number): Float32Array {
    return new Float32Array(frames).fill(value);
}

/** A linear ramp from `from` to `to` across `frames` samples (the last sample stops short of `to`). */
export function ramp(from: number, to: number, frames: number): Float32Array {
    return Float32Array.from({ length: frames }, (_, frame) => from + ((to - from) * frame) / frames);
}

export type ExponentialSweep = {
    /** Instantaneous frequency in Hz at time `t` seconds. */
    frequencyAt: (t: number) => number;
    /** Phase in radians at time `t` seconds; the sample at `t` is `amplitude * sin(phaseAt(t))`. */
    phaseAt: (t: number) => number;
};

/** Exponential (logarithmic) sweep: f(t) = f0 * (f1/f0)^(t/T), phase integrated in closed form. */
export function exponentialSweep(input: { f0: number; f1: number; duration: number }): ExponentialSweep {
    const { f0, f1, duration } = input;
    const logRatio = Math.log(f1 / f0);
    return {
        frequencyAt: (t) => f0 * Math.exp((logRatio * t) / duration),
        phaseAt: (t) => ((2 * Math.PI * f0 * duration) / logRatio) * (Math.exp((logRatio * t) / duration) - 1),
    };
}

/** The sweep sampled at `rate` over `Math.round(duration * rate)` frames. */
export function sampleSweep(input: {
    sweep: ExponentialSweep;
    amplitude: number;
    rate: number;
    frames: number;
}): Float32Array {
    const { sweep, amplitude, rate, frames } = input;
    return Float32Array.from({ length: frames }, (_, frame) => amplitude * Math.sin(sweep.phaseAt(frame / rate)));
}

// ---------------------------------------------------------------------------
// Measurement
// ---------------------------------------------------------------------------

export function rms(values: ArrayLike<number>): number {
    let sum = 0;
    for (let index = 0; index < values.length; index++) {
        sum += values[index]! * values[index]!;
    }
    return Math.sqrt(sum / values.length);
}

export function mean(values: ArrayLike<number>): number {
    let sum = 0;
    for (let index = 0; index < values.length; index++) {
        sum += values[index]!;
    }
    return sum / values.length;
}

/** Population variance about the sample mean. */
export function variance(values: ArrayLike<number>): number {
    const centre = mean(values);
    let sum = 0;
    for (let index = 0; index < values.length; index++) {
        const delta = values[index]! - centre;
        sum += delta * delta;
    }
    return sum / values.length;
}

export function toDb(powerRatio: number): number {
    return 10 * Math.log10(powerRatio);
}

export function hann(length: number): Float64Array {
    // Periodic form, the standard choice for spectral estimation.
    return Float64Array.from({ length }, (_, index) => 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / length));
}

/** In-place radix-2 complex FFT. `real.length` must be a power of two. */
function fft(real: Float64Array, imaginary: Float64Array): void {
    const size = real.length;
    if (size < 2 || (size & (size - 1)) !== 0 || imaginary.length !== size) {
        throw new Error('fft needs matching power-of-two buffers.');
    }
    for (let index = 1, reversed = 0; index < size; index++) {
        let bit = size >> 1;
        for (; reversed & bit; bit >>= 1) {
            reversed ^= bit;
        }
        reversed ^= bit;
        if (index < reversed) {
            [real[index], real[reversed]] = [real[reversed]!, real[index]!];
            [imaginary[index], imaginary[reversed]] = [imaginary[reversed]!, imaginary[index]!];
        }
    }
    for (let length = 2; length <= size; length <<= 1) {
        const angle = (-2 * Math.PI) / length;
        const stepReal = Math.cos(angle);
        const stepImaginary = Math.sin(angle);
        for (let start = 0; start < size; start += length) {
            let twiddleReal = 1;
            let twiddleImaginary = 0;
            for (let offset = 0; offset < length / 2; offset++) {
                const even = start + offset;
                const odd = even + length / 2;
                const productReal = real[odd]! * twiddleReal - imaginary[odd]! * twiddleImaginary;
                const productImaginary = real[odd]! * twiddleImaginary + imaginary[odd]! * twiddleReal;
                real[odd] = real[even]! - productReal;
                imaginary[odd] = imaginary[even]! - productImaginary;
                real[even] = real[even]! + productReal;
                imaginary[even] = imaginary[even]! + productImaginary;
                const nextReal = twiddleReal * stepReal - twiddleImaginary * stepImaginary;
                twiddleImaginary = twiddleReal * stepImaginary + twiddleImaginary * stepReal;
                twiddleReal = nextReal;
            }
        }
    }
}

/**
 * Hann-windowed one-sided power spectrum of `segment` frames of `signal` starting at `start`,
 * scaled so that summing a bin range gives that range's mean-square power: a full-scale
 * sine of amplitude A shows A^2/2 across its bins. Returns bins 0..segment/2.
 */
function windowedPowerSpectrum(signal: ArrayLike<number>, start: number, segment: number): Float64Array {
    const window = hann(segment);
    const real = new Float64Array(segment);
    const imaginary = new Float64Array(segment);
    let windowEnergy = 0;
    for (let index = 0; index < segment; index++) {
        real[index] = signal[start + index]! * window[index]!;
        windowEnergy += window[index]! * window[index]!;
    }
    fft(real, imaginary);
    const spectrum = new Float64Array(segment / 2 + 1);
    for (let bin = 0; bin <= segment / 2; bin++) {
        const energy = real[bin]! * real[bin]! + imaginary[bin]! * imaginary[bin]!;
        // Parseval: mean square = sum |X|^2 / (N * sum w^2). Interior bins stand for two mirrored bins.
        const onesided = bin === 0 || bin === segment / 2 ? 1 : 2;
        spectrum[bin] = (onesided * energy) / (segment * windowEnergy);
    }
    return spectrum;
}

/** Mean-square power of one Hann-windowed segment between `lowHz` and `highHz` (inclusive bin range). */
export function bandPower(input: {
    signal: ArrayLike<number>;
    start: number;
    segment: number;
    rate: number;
    lowHz: number;
    highHz: number;
}): number {
    const { signal, start, segment, rate, lowHz, highHz } = input;
    const spectrum = windowedPowerSpectrum(signal, start, segment);
    const firstBin = Math.max(0, Math.ceil((lowHz * segment) / rate));
    const lastBin = Math.min(segment / 2, Math.floor((highHz * segment) / rate));
    let power = 0;
    for (let bin = firstBin; bin <= lastBin; bin++) {
        power += spectrum[bin]!;
    }
    return power;
}

/**
 * Welch power spectral density (Hann, 50% overlap) in signal-units^2 per Hz, one-sided,
 * bins 0..segment/2. Its mean over all bins times rate/2 is the signal variance.
 */
export function welchPsd(signal: ArrayLike<number>, segment: number, rate: number): Float64Array {
    const hop = segment / 2;
    const window = hann(segment);
    let windowEnergy = 0;
    for (const value of window) {
        windowEnergy += value * value;
    }
    const psd = new Float64Array(segment / 2 + 1);
    let segments = 0;
    for (let start = 0; start + segment <= signal.length; start += hop) {
        const real = new Float64Array(segment);
        const imaginary = new Float64Array(segment);
        for (let index = 0; index < segment; index++) {
            real[index] = signal[start + index]! * window[index]!;
        }
        fft(real, imaginary);
        for (let bin = 0; bin <= segment / 2; bin++) {
            const onesided = bin === 0 || bin === segment / 2 ? 1 : 2;
            psd[bin] = psd[bin]! + (onesided * (real[bin]! ** 2 + imaginary[bin]! ** 2)) / (rate * windowEnergy);
        }
        segments++;
    }
    if (segments === 0) {
        throw new Error('welchPsd needs at least one full segment.');
    }
    for (let bin = 0; bin < psd.length; bin++) {
        psd[bin] = psd[bin]! / segments;
    }
    return psd;
}

/** Mean of PSD bins whose centre lies in [lowHz, highHz). */
export function psdBandMean(psd: Float64Array, rate: number, lowHz: number, highHz: number): number {
    const segment = (psd.length - 1) * 2;
    const first = Math.round((lowHz * segment) / rate);
    const last = Math.min(psd.length, Math.round((highHz * segment) / rate));
    let sum = 0;
    for (let bin = first; bin < last; bin++) {
        sum += psd[bin]!;
    }
    return sum / (last - first);
}

/**
 * Least-squares fit of `a*sin(w n) + b*cos(w n)` to `signal[start .. start+length)`.
 * The two-regressor normal equations are solved exactly, so a window that is not an integer
 * number of cycles does not bias the amplitude. `power` is the fitted mean-square (a^2+b^2)/2.
 */
export function fitSine(input: {
    signal: ArrayLike<number>;
    start: number;
    length: number;
    hz: number;
    rate: number;
}): { sin: number; cos: number; amplitude: number; power: number } {
    const { signal, start, length, hz, rate } = input;
    const step = (2 * Math.PI * hz) / rate;
    let ss = 0,
        cc = 0,
        sc = 0,
        sy = 0,
        cy = 0;
    for (let index = 0; index < length; index++) {
        const sinValue = Math.sin(step * (start + index));
        const cosValue = Math.cos(step * (start + index));
        const value = signal[start + index]!;
        ss += sinValue * sinValue;
        cc += cosValue * cosValue;
        sc += sinValue * cosValue;
        sy += sinValue * value;
        cy += cosValue * value;
    }
    const determinant = ss * cc - sc * sc;
    const sinCoefficient = (sy * cc - cy * sc) / determinant;
    const cosCoefficient = (cy * ss - sy * sc) / determinant;
    return {
        sin: sinCoefficient,
        cos: cosCoefficient,
        amplitude: Math.hypot(sinCoefficient, cosCoefficient),
        power: (sinCoefficient ** 2 + cosCoefficient ** 2) / 2,
    };
}

/** `signal` minus `sin*sin(w n) + cos*cos(w n)`, the component a `fitSine` over frame 0 onwards found. */
export function removeSine(input: {
    signal: ArrayLike<number>;
    hz: number;
    rate: number;
    sin: number;
    cos: number;
}): Float64Array {
    const { signal, hz, rate, sin, cos } = input;
    const step = (2 * Math.PI * hz) / rate;
    return Float64Array.from(
        { length: signal.length },
        (_, index) => signal[index]! - sin * Math.sin(step * index) - cos * Math.cos(step * index)
    );
}

/** Print a measured number so a passing nightly run still records how much margin it had. */
export function reportMeasurement(label: string, detail: string): void {
    console.info(`[export-conformance] ${label}: ${detail}`);
}

// ---------------------------------------------------------------------------
// Product-facing plumbing (no product value import)
// ---------------------------------------------------------------------------

export type DitherSettings = { mode: 'tpdf' | 'none'; seed?: number };

type CapturedBrowserDestination = {
    kind: 'browser';
    suggestedName: string;
    extension: string;
    mime: string;
    archive: false;
};

/**
 * Stub `window.showSaveFilePicker` the way the product's browser tests do, run an export
 * against the destination it hands out, and return the single raw file's committed bytes.
 */
async function captureBrowserExport(input: {
    suggestedName: string;
    run: (destination: CapturedBrowserDestination) => Promise<void>;
}): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    const picker = vi.fn(async () => ({
        createWritable: async () => ({
            write: async (bytes: Uint8Array) => {
                chunks.push(bytes.slice());
            },
            close: async () => {},
            abort: async () => {},
        }),
    }));
    vi.stubGlobal('window', { showSaveFilePicker: picker });
    try {
        await input.run({
            kind: 'browser',
            suggestedName: input.suggestedName,
            extension: '.bin',
            mime: 'application/octet-stream',
            archive: false,
        });
    } finally {
        vi.unstubAllGlobals();
    }
    return joinChunks(chunks);
}

function joinChunks(chunks: readonly Uint8Array[]): Uint8Array {
    const joined = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
        joined.set(chunk, offset);
        offset += chunk.length;
    }
    return joined;
}

export type ShippedDecoder = {
    decode_audio_bytes: (bytes: Uint8Array) => {
        channels: number;
        sample_rate: number;
        total_frames: number;
        take_samples: () => Float32Array;
    };
};

/** Load the shipped symphonia decoder from `public/wasm`, as the product's own tests do. */
export async function loadShippedDecoder(): Promise<ShippedDecoder> {
    const url = pathToFileURL(resolve('public/wasm/daw-wasm-decoder/daw_wasm_decoder.js'));
    const module: ShippedDecoder & { initSync: (input: { module: Uint8Array }) => unknown } = await import(
        /* @vite-ignore */ url.href
    );
    module.initSync({ module: await readFile(new URL('daw_wasm_decoder_bg.wasm', url)) });
    return module;
}

// ---------------------------------------------------------------------------
// Any-format export plumbing
// ---------------------------------------------------------------------------

export type DeliveryFormat = 'wav' | 'mp3' | 'flac' | 'ogg' | 'opus';

/** A one-format delivery target shaped like the product's resolved target. */
export function deliveryTarget(input: {
    format: DeliveryFormat;
    sampleRate: number;
    channels: 1 | 2;
    bitDepth?: 16 | 24 | 32;
    mp3BitRate?: number;
    dither?: DitherSettings;
    normalization?: { targetLufs: number; ceilingDbTp: number };
}) {
    const dither: DitherSettings = input.dither ?? { mode: 'none' };
    return {
        id: 'conformance',
        name: 'Conformance',
        formats: [input.format],
        sampleRate: input.sampleRate,
        channels: input.channels,
        bitDepth: input.bitDepth ?? 24,
        mp3BitRate: input.mp3BitRate ?? 192,
        dither,
        metadata: undefined,
        normalization: input.normalization ? ('r128' as const) : ('off' as const),
        targetLufs: input.normalization?.targetLufs ?? -23,
        ceilingDbTp: input.normalization?.ceilingDbTp ?? -1,
    };
}

export type ConformanceTarget = ReturnType<typeof deliveryTarget>;

/** Borrowed PCM of one or two channels shaped like the product's `ExportAudioSource`. */
export function pcmSource(channels: readonly Float32Array[], sampleRate: number) {
    return {
        length: channels[0]!.length,
        sampleRate,
        numberOfChannels: channels.length,
        getChannelData: (channel: number) => channels[channel]!,
    };
}

type ConformanceSource = ReturnType<typeof pcmSource>;

/**
 * Drive one single-format export through `streamExport` and return the committed file bytes,
 * and whether the product reported the target as limited by its true-peak ceiling.
 * `beforeExport` runs inside the export, after the save picker is stubbed and before the
 * product starts: Ogg and Opus install their Worker stand-in there, because the stub is
 * removed again when the export ends.
 */
export async function exportBytes(input: {
    streamExport: typeof productStreamExport;
    target: ConformanceTarget;
    source: ConformanceSource;
    beforeExport?: () => void;
}): Promise<{ bytes: Uint8Array; limited: boolean }> {
    const format = input.target.formats[0];
    if (format === undefined) {
        throw new Error('The target names no format.');
    }
    const suggestedName = `conformance.${format}`;
    let limited = false;
    const bytes = await captureBrowserExport({
        suggestedName,
        run: async (destination) => {
            input.beforeExport?.();
            const stream = await input.streamExport({
                destination,
                targets: [input.target],
                checkCancelled: () => {},
            });
            await stream.writeAudio({
                source: input.source,
                name: 'conformance',
                onProgress: () => {},
                onLimited: () => {
                    limited = true;
                },
            });
            await stream.commit(() => {});
        },
    });
    return { bytes, limited };
}

export type DecodedAudio = {
    channels: number;
    sampleRate: number;
    /** The decoder's own `total_frames` claim. */
    totalFrames: number;
    /** Frames actually returned: samples / channels. */
    frames: number;
    planar: Float32Array[];
};

/** Decode with the shipped decoder; `take_samples()` consumes the wasm object, so metadata is read first. */
export function decodeBytes(decoder: ShippedDecoder, bytes: Uint8Array): DecodedAudio {
    const decoded = decoder.decode_audio_bytes(bytes);
    const channels = decoded.channels;
    const sampleRate = decoded.sample_rate;
    const totalFrames = decoded.total_frames;
    const interleaved = decoded.take_samples();
    const frames = interleaved.length / channels;
    const planar = Array.from({ length: channels }, (_, channel) =>
        Float32Array.from({ length: frames }, (_, frame) => interleaved[frame * channels + channel]!)
    );
    return { channels, sampleRate, totalFrames, frames, planar };
}

export function dbFromAmplitude(amplitude: number): number {
    return 20 * Math.log10(amplitude);
}

export function amplitudeFromDb(db: number): number {
    return 10 ** (db / 20);
}

/**
 * Pink-ish noise: white noise through Paul Kellet's three-pole 1/f approximation, scaled so its
 * RMS is exactly `rms` (linear). A different seed gives an independent channel.
 */
export function pinkNoise(input: { frames: number; rms: number; seed: number }): Float32Array {
    const rng = createRng(input.seed);
    const raw = new Float64Array(input.frames);
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    for (let frame = 0; frame < input.frames; frame++) {
        const white = 2 * rng() - 1;
        b0 = 0.99765 * b0 + white * 0.099046;
        b1 = 0.963 * b1 + white * 0.2965164;
        b2 = 0.57 * b2 + white * 1.0526913;
        raw[frame] = b0 + b1 + b2 + white * 0.1848;
    }
    const scale = input.rms / rms(raw);
    return Float32Array.from(raw, (value) => value * scale);
}

/**
 * The lag in [-maxLag, maxLag] at which `measured` best matches `reference`, taken over
 * reference frames [start, start + length): argmax of sum reference[n] * measured[n + lag].
 * A positive lag means the measured signal is late.
 */
export function correlationLag(input: {
    reference: ArrayLike<number>;
    measured: ArrayLike<number>;
    start: number;
    length: number;
    maxLag: number;
}): number {
    const { reference, measured, start, length, maxLag } = input;
    let bestLag = 0;
    let best = Number.NEGATIVE_INFINITY;
    for (let lag = -maxLag; lag <= maxLag; lag++) {
        let sum = 0;
        for (let frame = start; frame < start + length; frame++) {
            const index = frame + lag;
            if (index >= 0 && index < measured.length) {
                sum += reference[frame]! * measured[index]!;
            }
        }
        if (sum > best) {
            best = sum;
            bestLag = lag;
        }
    }
    return bestLag;
}

// ---------------------------------------------------------------------------
// Container parsers: read the written bytes, not the product's intent
// ---------------------------------------------------------------------------

function ascii(bytes: Uint8Array, offset: number, length: number): string {
    return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

function viewOf(bytes: Uint8Array): DataView {
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

type WavFile = {
    riffSize: number;
    fileLength: number;
    chunkIds: string[];
    fmt: {
        formatTag: number;
        channels: number;
        sampleRate: number;
        byteRate: number;
        blockAlign: number;
        bitsPerSample: number;
    };
    dataSize: number;
    /** Offset of the first data byte. */
    dataOffset: number;
    /** `dwSampleLength` of the `fact` chunk, when the file has one. */
    factSampleLength: number | undefined;
};

/** Walk the RIFF chunk list of a WAV file. */
export function parseWav(bytes: Uint8Array): WavFile {
    const view = viewOf(bytes);
    if (ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WAVE') {
        throw new Error('Not a RIFF/WAVE file.');
    }
    const chunkIds: string[] = [];
    let fmt: WavFile['fmt'] | undefined;
    let dataSize: number | undefined;
    let dataOffset = 0;
    let factSampleLength: number | undefined;
    let offset = 12;
    while (offset + 8 <= bytes.length) {
        const id = ascii(bytes, offset, 4);
        const size = view.getUint32(offset + 4, true);
        chunkIds.push(id);
        if (id === 'fmt ') {
            fmt = {
                formatTag: view.getUint16(offset + 8, true),
                channels: view.getUint16(offset + 10, true),
                sampleRate: view.getUint32(offset + 12, true),
                byteRate: view.getUint32(offset + 16, true),
                blockAlign: view.getUint16(offset + 20, true),
                bitsPerSample: view.getUint16(offset + 22, true),
            };
        } else if (id === 'fact') {
            factSampleLength = view.getUint32(offset + 8, true);
        } else if (id === 'data') {
            dataSize = size;
            dataOffset = offset + 8;
        }
        offset += 8 + size + (size & 1);
    }
    if (!fmt || dataSize === undefined) {
        throw new Error('WAV file lacks a fmt or data chunk.');
    }
    const riffSize = view.getUint32(4, true);
    return { riffSize, fileLength: bytes.length, chunkIds, fmt, dataSize, dataOffset, factSampleLength };
}

/** The STREAMINFO block that follows "fLaC": sample rate (20 bits), channels-1 (3), bps-1 (5), samples (36). */
export function parseFlacStreamInfo(bytes: Uint8Array) {
    if (ascii(bytes, 0, 4) !== 'fLaC') {
        throw new Error('Not a FLAC file.');
    }
    const blockType = bytes[4]! & 0x7f;
    const blockLength = (bytes[5]! << 16) | (bytes[6]! << 8) | bytes[7]!;
    if (blockType !== 0 || blockLength !== 34) {
        throw new Error('The first FLAC block is not a 34-byte STREAMINFO.');
    }
    // Bytes 10..17 of the block (after min/max block size and frame size) hold the packed fields.
    const packed = viewOf(bytes).getBigUint64(8 + 10, false);
    return {
        sampleRate: Number(packed >> 44n),
        channels: Number((packed >> 41n) & 7n) + 1,
        bitsPerSample: Number((packed >> 36n) & 31n) + 1,
        totalSamples: Number(packed & 0xfffffffffn),
    };
}

const MPEG1_LAYER3_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MPEG1_RATES = [44100, 48000, 32000];

/** The first MPEG audio frame header, after any ID3v2 tag. */
export function parseMp3FirstFrame(bytes: Uint8Array) {
    let offset = 0;
    if (ascii(bytes, 0, 3) === 'ID3') {
        offset =
            10 +
            (((bytes[6]! & 0x7f) << 21) | ((bytes[7]! & 0x7f) << 14) | ((bytes[8]! & 0x7f) << 7) | (bytes[9]! & 0x7f));
    }
    for (; offset + 4 <= bytes.length; offset++) {
        if (bytes[offset] === 0xff && (bytes[offset + 1]! & 0xe0) === 0xe0) {
            const second = bytes[offset + 1]!;
            const third = bytes[offset + 2]!;
            const fourth = bytes[offset + 3]!;
            const bitrateIndex = third >> 4;
            const rateIndex = (third >> 2) & 3;
            // Skip a false sync inside the stream's own bytes: layer 0, bitrate 0 or 15, rate 3 are invalid.
            if (((second >> 1) & 3) === 0 || bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) {
                continue;
            }
            return {
                offset,
                versionBits: (second >> 3) & 3,
                layerBits: (second >> 1) & 3,
                bitrateIndex,
                bitrateKbps: MPEG1_LAYER3_KBPS[bitrateIndex]!,
                rateIndex,
                sampleRate: MPEG1_RATES[rateIndex]!,
                channelMode: fourth >> 6,
            };
        }
    }
    throw new Error('No MPEG audio frame found.');
}

/** Body of the first Ogg page: the identification header of Vorbis and the OpusHead of Opus. */
function firstOggPageBody(bytes: Uint8Array): Uint8Array {
    if (ascii(bytes, 0, 4) !== 'OggS') {
        throw new Error('Not an Ogg file.');
    }
    const segments = bytes[26]!;
    let bodyLength = 0;
    for (let segment = 0; segment < segments; segment++) {
        bodyLength += bytes[27 + segment]!;
    }
    const bodyStart = 27 + segments;
    return bytes.subarray(bodyStart, bodyStart + bodyLength);
}

export function parseVorbisIdentification(bytes: Uint8Array) {
    const body = firstOggPageBody(bytes);
    if (body[0] !== 1 || ascii(body, 1, 6) !== 'vorbis') {
        throw new Error('The first Ogg packet is not a Vorbis identification header.');
    }
    const view = viewOf(body);
    return { channels: body[11]!, sampleRate: view.getUint32(12, true) };
}

export function parseOpusHead(bytes: Uint8Array) {
    const body = firstOggPageBody(bytes);
    if (ascii(body, 0, 8) !== 'OpusHead') {
        throw new Error('The first Ogg packet is not an OpusHead.');
    }
    const view = viewOf(body);
    return {
        channels: body[9]!,
        preSkip: view.getUint16(10, true),
        inputSampleRate: view.getUint32(12, true),
        outputGain: view.getInt16(16, true),
    };
}
