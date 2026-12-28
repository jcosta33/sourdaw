// @vitest-environment node
/**
 * NIGHTLY-ONLY conformance suite for the container and channel contract of the export path.
 *
 * PR CI must not run it. The gate is off by default, so a normal `pnpm test:run` collects zero
 * cases here and loads no product code (the product is imported inside `beforeAll`, behind the
 * gate). The nightly job sets `SOURDAW_EXPORT_CONFORMANCE=1`. To run it locally:
 *
 *   SOURDAW_EXPORT_CONFORMANCE=1 node scripts/resourceGuard.ts --profile focused --show-output -- \
 *       pnpm test:run src/modules/AudioRendering/useCases/audioExport/__tests__/exportConformance.format.spec.ts
 *
 * Every case parses the bytes `streamExport` committed, not the product's intent. A file that
 * another application opens must say what it holds:
 *   - WAV: Microsoft/IBM RIFF WAVE, the `fmt ` and `data` chunks; the RIFF size is the file
 *     length minus the 8-byte RIFF header; format tag 1 is integer PCM, 3 is IEEE float. A
 *     non-PCM format also needs a `fact` chunk whose dwSampleLength is frames per channel.
 *   - FLAC: the format specification (RFC 9639) fixes STREAMINFO as the first, 34-byte block
 *     after the "fLaC" marker: 20 bits of sample rate, 3 of channels - 1, 5 of bits per sample - 1
 *     and 36 of total samples.
 *   - MP3: ISO/IEC 11172-3 frame header (sync, version, layer, bitrate index, sampling
 *     frequency index, channel mode where 3 is a single channel).
 *   - Ogg Vorbis: the Vorbis I identification header (channels, sample rate).
 *   - Opus: RFC 7845 section 5.1, the OpusHead (channel count, pre-skip, input sample rate,
 *     output gain). Opus always encodes at 48 kHz (`OPUS_SAMPLE_RATE` in `streamExport`), so a
 *     target at another rate is converted first and the header's input-sample-rate field, which
 *     is informational and records the rate of the PCM that was encoded, holds 48000. The output
 *     gain is 0: the product never asks a player to change level.
 */
import { beforeAll, describe, expect, it } from 'vitest';

import {
    amplitudeFromDb,
    createRng,
    dbFromAmplitude,
    decodeBytes,
    deliveryTarget,
    exportBytes,
    fitSine,
    loadShippedDecoder,
    parseFlacStreamInfo,
    parseMp3FirstFrame,
    parseOpusHead,
    parseVorbisIdentification,
    parseWav,
    pcmSource,
    reportMeasurement,
    sine,
    toDb,
    type ConformanceTarget,
    type ShippedDecoder,
} from './exportConformanceFixtures';

const TIMEOUT = 120_000;
const LSB_24 = 2 ** -23;

// The product is loaded only here, and only when the gate is open.
async function loadProduct() {
    const [{ streamExport }, { useRealOggWorkerTransport }] = await Promise.all([
        import('../streamExport'),
        // Node has no Worker; this runs the real codec worker in process.
        import('../../../testing/oggCodecTestWorker'),
    ]);
    return { streamExport, useRealOggWorkerTransport };
}

/** Seeded noise at +-0.25, a different stream per channel. */
function noiseChannels(input: { channels: number; frames: number; seed: number }): Float32Array[] {
    return Array.from({ length: input.channels }, (_, channel) => {
        const rng = createRng(input.seed + channel);
        return Float32Array.from({ length: input.frames }, () => 0.25 * (2 * rng() - 1));
    });
}

describe.runIf(process.env.SOURDAW_EXPORT_CONFORMANCE === '1')('export conformance: formats and channels', () => {
    let product: Awaited<ReturnType<typeof loadProduct>>;
    let decoder: ShippedDecoder;

    beforeAll(async () => {
        product = await loadProduct();
        decoder = await loadShippedDecoder();
    });

    function write(input: { target: ConformanceTarget; channels: readonly Float32Array[]; sourceRate: number }) {
        return exportBytes({
            streamExport: product.streamExport,
            target: input.target,
            source: pcmSource(input.channels, input.sourceRate),
            beforeExport: product.useRealOggWorkerTransport,
        });
    }

    describe('WAV', () => {
        const FRAMES = 5000;
        const cases = ([16, 24, 32] as const).flatMap((bitDepth) =>
            ([1, 2] as const).flatMap((channels) =>
                ([44100, 96000] as const).map((rate) => ({ bitDepth, channels, rate }))
            )
        );

        it.each(cases)(
            'writes consistent RIFF, fmt and data fields: $bitDepth-bit, $channels ch, $rate Hz',
            { timeout: TIMEOUT },
            async ({ bitDepth, channels, rate }) => {
                const { bytes } = await write({
                    target: deliveryTarget({ format: 'wav', sampleRate: rate, channels, bitDepth }),
                    channels: noiseChannels({ channels, frames: FRAMES, seed: 11 }),
                    sourceRate: rate,
                });
                const wav = parseWav(bytes);
                const blockAlign = (channels * bitDepth) / 8;
                expect(wav.riffSize).toBe(wav.fileLength - 8);
                expect(wav.fmt).toEqual({
                    formatTag: bitDepth === 32 ? 3 : 1,
                    channels,
                    sampleRate: rate,
                    byteRate: rate * blockAlign,
                    blockAlign,
                    bitsPerSample: bitDepth,
                });
                expect(wav.dataSize).toBe(FRAMES * blockAlign);
                expect(wav.chunkIds).toEqual(bitDepth === 32 ? ['fmt ', 'fact', 'data'] : ['fmt ', 'data']);
                expect(wav.factSampleLength).toBe(bitDepth === 32 ? FRAMES : undefined);
                expect(wav.dataOffset + wav.dataSize).toBeLessThanOrEqual(wav.fileLength);
                const decoded = decodeBytes(decoder, bytes);
                expect(decoded.channels).toBe(channels);
                expect(decoded.sampleRate).toBe(rate);
                expect(decoded.totalFrames).toBe(FRAMES);
            }
        );
    });

    describe('FLAC', () => {
        const FRAMES = 20000;
        const cases = ([16, 24] as const).flatMap((bitDepth) =>
            ([1, 2] as const).flatMap((channels) =>
                ([44100, 96000] as const).map((rate) => ({ bitDepth, channels, rate }))
            )
        );

        it.each(cases)(
            'writes a STREAMINFO that matches the request: $bitDepth-bit, $channels ch, $rate Hz',
            { timeout: TIMEOUT },
            async ({ bitDepth, channels, rate }) => {
                const { bytes } = await write({
                    target: deliveryTarget({ format: 'flac', sampleRate: rate, channels, bitDepth }),
                    channels: noiseChannels({ channels, frames: FRAMES, seed: 21 }),
                    sourceRate: rate,
                });
                expect(parseFlacStreamInfo(bytes)).toEqual({
                    sampleRate: rate,
                    channels,
                    bitsPerSample: bitDepth,
                    totalSamples: FRAMES,
                });
            }
        );
    });

    describe('MP3', () => {
        const MPEG1 = 3;
        const LAYER_III = 1;
        const BITRATE_INDEX = { 128: 9, 192: 11 } as const;
        const RATE_INDEX = { 44100: 0, 48000: 1 } as const;
        const cases = ([44100, 48000] as const).flatMap((rate) =>
            ([1, 2] as const).flatMap((channels) => ([128, 192] as const).map((kbps) => ({ rate, channels, kbps })))
        );

        it.each(cases)(
            'writes a first frame header for $kbps kbps, $channels ch, $rate Hz',
            { timeout: TIMEOUT },
            async ({ rate, channels, kbps }) => {
                const { bytes } = await write({
                    target: deliveryTarget({ format: 'mp3', sampleRate: rate, channels, mp3BitRate: kbps }),
                    channels: noiseChannels({ channels, frames: rate / 2, seed: 31 }),
                    sourceRate: rate,
                });
                const frame = parseMp3FirstFrame(bytes);
                expect(frame.versionBits).toBe(MPEG1);
                expect(frame.layerBits).toBe(LAYER_III);
                expect(frame.rateIndex).toBe(RATE_INDEX[rate]);
                expect(frame.bitrateIndex).toBe(BITRATE_INDEX[kbps]);
                // Mode 3 is a single channel; 0 stereo, 1 joint stereo and 2 dual channel are not.
                expect(frame.channelMode === 3).toBe(channels === 1);
                const decoded = decodeBytes(decoder, bytes);
                expect(decoded.totalFrames).toBe(rate / 2);
                expect(decoded.frames).toBe(rate / 2);
            }
        );
    });

    describe('Ogg Vorbis and Opus', () => {
        const FRAMES = 12000;
        const vorbisCases = ([1, 2] as const).flatMap((channels) =>
            ([44100, 48000, 96000] as const).map((rate) => ({ channels, rate }))
        );

        it.each(vorbisCases)(
            'writes a Vorbis identification header for $channels ch at $rate Hz',
            { timeout: TIMEOUT },
            async ({ channels, rate }) => {
                const { bytes } = await write({
                    target: deliveryTarget({ format: 'ogg', sampleRate: rate, channels }),
                    channels: noiseChannels({ channels, frames: FRAMES, seed: 41 }),
                    sourceRate: rate,
                });
                expect(parseVorbisIdentification(bytes)).toEqual({ channels, sampleRate: rate });
            }
        );

        it.each(vorbisCases)(
            'writes an OpusHead for $channels ch from a $rate Hz target: 48 kHz input, output gain 0',
            { timeout: TIMEOUT },
            async ({ channels, rate }) => {
                const { bytes } = await write({
                    target: deliveryTarget({ format: 'opus', sampleRate: rate, channels }),
                    channels: noiseChannels({ channels, frames: FRAMES, seed: 51 }),
                    sourceRate: rate,
                });
                const head = parseOpusHead(bytes);
                expect(head.channels).toBe(channels);
                expect(head.inputSampleRate).toBe(48000);
                expect(head.outputGain).toBe(0);
            }
        );
    });

    describe('channel layout', () => {
        const RATE = 48000;
        const FRAMES = RATE;
        const LEFT_HZ = 440;
        const RIGHT_HZ = 1250;
        const AMPLITUDE = 0.25;
        const MAX_CROSSTALK_DB = -100;
        // Undithered 24-bit error: half an LSB of rounding, plus the Float32 buffer a downmix is
        // held in (half an ulp below 0.25 is 2^-27, a sixteenth of an LSB).
        const QUANTISATION_LSB = 0.5 + 1 / 16;
        const formats = [
            { label: 'WAV 24-bit', format: 'wav' as const },
            { label: 'FLAC 24-bit', format: 'flac' as const },
        ];

        function stereoSource() {
            return [
                sine({ amplitude: AMPLITUDE, hz: LEFT_HZ, rate: RATE, frames: FRAMES }),
                sine({ amplitude: AMPLITUDE, hz: RIGHT_HZ, rate: RATE, frames: FRAMES }),
            ];
        }

        function tonePower(signal: Float32Array, hz: number) {
            return fitSine({ signal, start: 0, length: signal.length, hz, rate: RATE }).power;
        }

        it.each(formats)(
            'keeps each tone on its own channel with crosstalk under -100 dB: $label',
            { timeout: TIMEOUT },
            async ({ format }) => {
                const { bytes } = await write({
                    target: deliveryTarget({ format, sampleRate: RATE, channels: 2, bitDepth: 24 }),
                    channels: stereoSource(),
                    sourceRate: RATE,
                });
                const decoded = decodeBytes(decoder, bytes);
                const left = decoded.planar[0]!;
                const right = decoded.planar[1]!;
                const leftIntoRight = toDb(tonePower(right, LEFT_HZ) / tonePower(left, LEFT_HZ));
                const rightIntoLeft = toDb(tonePower(left, RIGHT_HZ) / tonePower(right, RIGHT_HZ));
                reportMeasurement(
                    `channel layout ${format}`,
                    `L tone in R=${leftIntoRight.toFixed(1)} dB, R tone in L=${rightIntoLeft.toFixed(1)} dB, ` +
                        `L level=${dbFromAmplitude(Math.sqrt(2 * tonePower(left, LEFT_HZ))).toFixed(3)} dBFS`
                );
                expect(Math.sqrt(2 * tonePower(left, LEFT_HZ))).toBeCloseTo(AMPLITUDE, 3);
                expect(Math.sqrt(2 * tonePower(right, RIGHT_HZ))).toBeCloseTo(AMPLITUDE, 3);
                expect(leftIntoRight).toBeLessThanOrEqual(MAX_CROSSTALK_DB);
                expect(rightIntoLeft).toBeLessThanOrEqual(MAX_CROSSTALK_DB);
            }
        );

        it.each(formats)(
            'writes (L + R) / 2 for a stereo source on a mono target: $label',
            { timeout: TIMEOUT },
            async ({ format }) => {
                const source = stereoSource();
                const { bytes } = await write({
                    target: deliveryTarget({ format, sampleRate: RATE, channels: 1, bitDepth: 24 }),
                    channels: source,
                    sourceRate: RATE,
                });
                const decoded = decodeBytes(decoder, bytes);
                expect(decoded.channels).toBe(1);
                expect(decoded.frames).toBe(FRAMES);
                let worst = 0;
                for (let frame = 0; frame < FRAMES; frame++) {
                    const expected = (source[0]![frame]! + source[1]![frame]!) / 2;
                    worst = Math.max(worst, Math.abs(decoded.planar[0]![frame]! - expected));
                }
                reportMeasurement(`downmix ${format}`, `max |error|=${(worst / LSB_24).toFixed(3)} LSB of 24-bit`);
                expect(worst).toBeLessThanOrEqual(QUANTISATION_LSB * LSB_24);
            }
        );

        it.each(formats)(
            'writes identical L and R for a mono source on a stereo target: $label',
            { timeout: TIMEOUT },
            async ({ format }) => {
                const mono = sine({ amplitude: AMPLITUDE, hz: LEFT_HZ, rate: RATE, frames: FRAMES });
                const { bytes } = await write({
                    target: deliveryTarget({ format, sampleRate: RATE, channels: 2, bitDepth: 24 }),
                    channels: [mono],
                    sourceRate: RATE,
                });
                const decoded = decodeBytes(decoder, bytes);
                expect(decoded.channels).toBe(2);
                expect(decoded.frames).toBe(FRAMES);
                let mismatches = 0;
                let worst = 0;
                for (let frame = 0; frame < FRAMES; frame++) {
                    if (decoded.planar[0]![frame] !== decoded.planar[1]![frame]) {
                        mismatches++;
                    }
                    worst = Math.max(worst, Math.abs(decoded.planar[0]![frame]! - mono[frame]!));
                }
                expect(mismatches).toBe(0);
                expect(worst).toBeLessThanOrEqual(QUANTISATION_LSB * LSB_24);
            }
        );
    });

    describe('length after a rate change', () => {
        const SOURCE_FRAMES = 10001;
        const RATES = [44100, 48000, 96000] as const;
        const allPairs = RATES.flatMap((input) => RATES.map((output) => ({ input, output })));
        const changedPairs = allPairs.filter(({ input, output }) => input !== output);
        const cases = changedPairs.flatMap((pair) => (['wav', 'flac'] as const).map((format) => ({ ...pair, format })));

        it.each(cases)(
            'writes Math.round(length * out / in) frames: $format, $input -> $output Hz',
            { timeout: TIMEOUT },
            async ({ input, output, format }) => {
                const { bytes } = await write({
                    target: deliveryTarget({ format, sampleRate: output, channels: 1, bitDepth: 24 }),
                    channels: [sine({ amplitude: amplitudeFromDb(-12), hz: 997, rate: input, frames: SOURCE_FRAMES })],
                    sourceRate: input,
                });
                const decoded = decodeBytes(decoder, bytes);
                const expected = Math.round((SOURCE_FRAMES * output) / input);
                expect(decoded.sampleRate).toBe(output);
                expect(decoded.totalFrames).toBe(expected);
                expect(decoded.frames).toBe(expected);
            }
        );
    });
});
