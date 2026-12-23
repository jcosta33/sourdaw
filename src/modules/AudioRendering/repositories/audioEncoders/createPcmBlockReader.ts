import { type ExportAudioSource } from '../../models/ExportAudioSource';
import { type PcmDitherOptions } from '../../models/PcmDitherOptions';

import { readExportPcmBlock } from './readExportPcmBlock';

const STEP = 0x6d2b79f5;

function uniform(state: { value: number }): number {
    state.value = (state.value + STEP) >>> 0;
    let value = state.value;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
}

function sanitize(value: number): number {
    if (Number.isFinite(value)) {
        return value;
    }
    if (value === Number.POSITIVE_INFINITY) {
        return 1;
    }
    if (value === Number.NEGATIVE_INFINITY) {
        return -1;
    }
    return 0;
}

function measurePeak(source: ExportAudioSource, channelCount: number, sourceGain: number): number {
    let peak = 0;
    for (let start = 0; start < source.length; start += 4096) {
        const channels = readExportPcmBlock({ source, start, length: Math.min(4096, source.length - start) });
        for (const channel of channels.slice(0, channelCount)) {
            for (const sample of channel) {
                const value = Math.abs(sample * sourceGain);
                if (Number.isFinite(value)) {
                    peak = Math.max(peak, value);
                }
            }
        }
    }
    return peak;
}

function assertPeak(peak: number): number {
    if (!Number.isFinite(peak) || peak < 0) {
        throw new Error('Invalid export PCM peak.');
    }
    return peak;
}

/** The peak the over gain answers to: the set's when the source belongs to one, else this file's own. */
function resolvePeak(source: ExportAudioSource, channelCount: number, sourceGain: number): number {
    if (source.setPeak !== undefined) {
        return assertPeak(source.setPeak);
    }
    if (source.samplePeak !== undefined) {
        return assertPeak(source.samplePeak) * sourceGain;
    }
    return measurePeak(source, channelCount, sourceGain);
}

/** The one over rule: scale a hot window down to full scale, unless the caller keeps its overs. */
function resolveOverGain(peak: number, keepOvers = false): number {
    if (keepOvers) {
        return 1;
    }
    return peak > 1 ? 1 / peak : 1;
}

/** Whole-window gain, then bounded channel-major TPDF. Recreating a reader replays a supplied seed. */
export function createPcmBlockReader(input: {
    source: ExportAudioSource;
    bitDepth: 16 | 24 | 32;
    dither?: PcmDitherOptions;
    channelLimit?: number;
    keepOvers?: boolean;
}) {
    const { source, bitDepth, channelLimit = source.numberOfChannels } = input;
    const channelCount = Math.min(channelLimit, source.numberOfChannels);
    if (
        !Number.isSafeInteger(source.length) ||
        source.length < 0 ||
        channelCount < 1 ||
        !Number.isSafeInteger(channelCount)
    ) {
        throw new Error('Invalid export PCM window.');
    }
    const sourceGain = source.gain ?? 1;
    if (!Number.isFinite(sourceGain) || sourceGain < 0) {
        throw new Error('Invalid export PCM gain.');
    }
    const peak = resolvePeak(source, channelCount, sourceGain);
    const gain = resolveOverGain(peak, input.keepOvers);
    const dither = input.dither ?? { mode: 'tpdf' };
    const seed = dither.seed ?? Math.floor(Math.random() * 0x100000000);
    // Multiplication is modulo 2^32; imul avoids losing low bits on long windows.
    const states = Array.from({ length: channelCount }, (_, channel) => ({
        value: (seed + Math.imul(Math.imul(2, source.length), Math.imul(channel, STEP))) >>> 0,
    }));
    let nextFrame = 0;
    return {
        gain,
        peak,
        seed,
        read(frameCount: number) {
            const length = Math.min(frameCount, source.length - nextFrame);
            if (!Number.isSafeInteger(frameCount) || frameCount < 1) {
                throw new Error('Invalid PCM block size.');
            }
            const start = nextFrame;
            nextFrame += length;
            const channels = readExportPcmBlock({ source, start, length }).slice(0, channelCount);
            const output = channels.map((channel, index) => {
                const values = bitDepth === 32 ? new Float32Array(length) : new Int32Array(length);
                // Readers decode code / 2^(b-1), so one scale serves both signs and the top code clamps.
                const fullScale = 2 ** (bitDepth - 1);
                const maxCode = fullScale - 1;
                for (let frame = 0; frame < length; frame++) {
                    const sample = sanitize(channel[frame]! * sourceGain * gain);
                    if (bitDepth === 32) {
                        values[frame] = sample;
                    } else {
                        const noise = dither.mode === 'none' ? 0 : uniform(states[index]!) - uniform(states[index]!);
                        values[frame] = Math.max(-fullScale, Math.min(maxCode, Math.round(sample * fullScale + noise)));
                    }
                }
                return values;
            });
            return { start, length, channels: output };
        },
    };
}
