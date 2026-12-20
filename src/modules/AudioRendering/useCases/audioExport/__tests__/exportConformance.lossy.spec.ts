// @vitest-environment node
/**
 * NIGHTLY-ONLY conformance suite for the timing of the lossy export path: Ogg Vorbis.
 *
 * PR CI must not run it. The gate is off by default, so a normal `pnpm test:run` collects zero
 * cases here and loads no product code (the product is imported inside `beforeAll`, behind the
 * gate). The nightly job sets `SOURDAW_EXPORT_CONFORMANCE=1`. To run it locally:
 *
 *   SOURDAW_EXPORT_CONFORMANCE=1 node scripts/resourceGuard.ts --profile focused --show-output -- \
 *       pnpm test:run src/modules/AudioRendering/useCases/audioExport/__tests__/exportConformance.lossy.spec.ts
 *
 * Scope. Only Ogg Vorbis is covered. Opus decoded alignment is not measured because the repo
 * ships no Opus decoder (its container pre-skip and granule fields are covered in
 * `opusEncoder.spec.ts`). MP3 is not covered here.
 *
 * Every measurement decodes the bytes `streamExport` wrote with the shipped symphonia decoder.
 * A musician who exports a loop or a take needs the file to land where the project put it:
 *   - sample-aligned start: a transient exported at frame N decodes at frame N;
 *   - exact length: the file holds the project's frames, no codec padding added or trimmed;
 *   - gapless looping: a loop that is exactly periodic repeats with no inserted or missing frames
 *     at the seam (lag 0), and its seam error stays within 20 dB of mid-loop error (the codec's own
 *     start-up and end-of-stream error, measured near 11 to 13 dB), in each channel against its own ideal.
 */
import { beforeAll, describe, expect, it } from 'vitest';

import {
    correlationLag,
    dbFromAmplitude,
    decodeBytes,
    deliveryTarget,
    exportBytes,
    hann,
    loadShippedDecoder,
    pcmSource,
    reportMeasurement,
    rms,
    toDb,
    type ShippedDecoder,
} from './exportConformanceFixtures';

const RATES = [44100, 48000, 96000] as const;
const TIMEOUT = 120_000;

// The product is loaded only here, and only when the gate is open.
async function loadProduct() {
    const [{ streamExport }, { useRealOggWorkerTransport }] = await Promise.all([
        import('../streamExport'),
        // Node has no Worker; this runs the real codec worker in process.
        import('../../../testing/oggCodecTestWorker'),
    ]);
    return { streamExport, useRealOggWorkerTransport };
}

describe.runIf(process.env.SOURDAW_EXPORT_CONFORMANCE === '1')('export conformance: Ogg Vorbis timing', () => {
    let product: Awaited<ReturnType<typeof loadProduct>>;
    let decoder: ShippedDecoder;

    beforeAll(async () => {
        product = await loadProduct();
        decoder = await loadShippedDecoder();
    });

    /** Export a stereo programme as Vorbis at its own rate and decode it. */
    async function exportVorbis(channels: readonly Float32Array[], rate: number) {
        const { bytes } = await exportBytes({
            streamExport: product.streamExport,
            target: deliveryTarget({ format: 'ogg', sampleRate: rate, channels: 2 }),
            source: pcmSource(channels, rate),
            beforeExport: product.useRealOggWorkerTransport,
        });
        const decoded = decodeBytes(decoder, bytes);
        expect(decoded.channels).toBe(2);
        expect(decoded.sampleRate).toBe(rate);
        return decoded;
    }

    /** Sum of integer-Hz tones with the given amplitudes and phases; periodic over one second. */
    function tones(input: { rate: number; frames: number; parts: { hz: number; amplitude: number; phase: number }[] }) {
        return Float32Array.from({ length: input.frames }, (_, frame) => {
            let value = 0;
            for (const part of input.parts) {
                value += part.amplitude * Math.sin((2 * Math.PI * part.hz * frame) / input.rate + part.phase);
            }
            return value;
        });
    }

    describe('sample-aligned start', () => {
        const BURST_FRAMES = 256;
        const MAX_LAG = 3000;

        it.each(RATES)(
            'decodes a 1 kHz burst at the frame it was written to, %i Hz',
            { timeout: TIMEOUT },
            async (rate) => {
                const frames = rate;
                const burstStart = Math.round(0.5 * rate);
                const window = hann(BURST_FRAMES);
                const left = new Float32Array(frames);
                for (let index = 0; index < BURST_FRAMES; index++) {
                    left[burstStart + index] = 0.5 * window[index]! * Math.sin((2 * Math.PI * 1000 * index) / rate);
                }
                // The right channel carries a different burst (2.5 kHz, at another frame), so each channel is
                // measured against its own reference and a channel swap fails.
                const rightStart = Math.round(0.6 * rate);
                const right = new Float32Array(frames);
                for (let index = 0; index < BURST_FRAMES; index++) {
                    right[rightStart + index] = 0.5 * window[index]! * Math.sin((2 * Math.PI * 2500 * index) / rate);
                }
                const decoded = await exportVorbis([left, right], rate);
                const leftLag = correlationLag({
                    reference: left,
                    measured: decoded.planar[0]!,
                    start: burstStart,
                    length: BURST_FRAMES,
                    maxLag: MAX_LAG,
                });
                const rightLag = correlationLag({
                    reference: right,
                    measured: decoded.planar[1]!,
                    start: rightStart,
                    length: BURST_FRAMES,
                    maxLag: MAX_LAG,
                });
                reportMeasurement(
                    `vorbis alignment ${rate}`,
                    `lag of maximum cross-correlation: left=${leftLag} right=${rightLag} frames`
                );
                expect(leftLag).toBe(0);
                expect(rightLag).toBe(0);
            }
        );
    });

    describe('exact length', () => {
        it.each(
            RATES.flatMap((rate) => [rate, rate + 137, Math.round(0.37 * rate)].map((frames) => ({ rate, frames })))
        )('decodes to exactly $frames frames at $rate Hz', { timeout: TIMEOUT }, async ({ rate, frames }) => {
            const source = tones({ rate, frames, parts: [{ hz: 440, amplitude: 0.3, phase: 0 }] });
            const decoded = await exportVorbis([source, source], rate);
            reportMeasurement(
                `vorbis length ${rate}`,
                `source=${frames} decoder total_frames=${decoded.totalFrames} decoded=${decoded.frames}`
            );
            expect(decoded.totalFrames).toBe(frames);
            expect(decoded.frames).toBe(frames);
        });
    });

    describe('gapless loop', () => {
        const SEAM_HALF_WIDTH = 1024;
        const MAX_LAG = 64;
        // Integer Hz over a one-second loop gives an integer number of cycles, so the end of the
        // loop meets its start with no phase step. Peak is at most 0.15 * 3 = 0.45.
        const LOOP_PARTS_LEFT = [
            { hz: 441, amplitude: 0.15, phase: 0.3 },
            { hz: 1000, amplitude: 0.15, phase: 1.1 },
            { hz: 3000, amplitude: 0.15, phase: 2.0 },
        ];
        const LOOP_PARTS_RIGHT = [
            { hz: 523, amplitude: 0.15, phase: 0.9 },
            { hz: 1500, amplitude: 0.15, phase: 0.2 },
            { hz: 2500, amplitude: 0.15, phase: 1.7 },
        ];

        // Seam error bound. Measured baseline at the head: the seam error is 10.86 / 12.68 / 11.15 dB above
        // mid-loop at 44.1 / 48 / 96 kHz, and the largest 512-frame block of the profile is 15.8 dB. That
        // excess is Vorbis start-up and end-of-stream coding error (the encoder has no history at the first
        // block and a truncated last block), not a gap: a gap moves the lag. A 256-frame dropout at the end
        // of the loop measured +28 to +31 dB, so 20 dB separates the codec's own error from a real defect.
        const MAX_SEAM_EXCESS_DB = 20;

        it.each(RATES.flatMap((rate) => [0, 1].map((channel) => ({ rate, channel }))))(
            'keeps the seam of a decoded one-second loop gapless and within 20 dB of mid-loop error, $rate Hz channel $channel',
            { timeout: TIMEOUT },
            async ({ rate, channel }) => {
                const left = tones({ rate, frames: rate, parts: LOOP_PARTS_LEFT });
                const right = tones({ rate, frames: rate, parts: LOOP_PARTS_RIGHT });
                const decoded = await exportVorbis([left, right], rate);
                expect(decoded.frames).toBe(rate);
                const own = channel === 0 ? left : right;
                // Play the decoded loop twice. The ideal signal is continuous across the seam because
                // the loop is exactly periodic, so the doubled decode lines up with it only if the
                // file holds exactly the loop's frames. Each channel is judged against its own ideal,
                // so a channel swap fails.
                const played = new Float64Array(2 * rate);
                played.set(decoded.planar[channel]!, 0);
                played.set(decoded.planar[channel]!, rate);
                const ideal = new Float64Array(2 * rate);
                ideal.set(own, 0);
                ideal.set(own, rate);
                const errorRms = (start: number, length: number) =>
                    rms(Float64Array.from({ length }, (_, index) => played[start + index]! - ideal[start + index]!));
                const mid = Math.round(rate / 2) - SEAM_HALF_WIDTH;
                const seamRms = errorRms(rate - SEAM_HALF_WIDTH, 2 * SEAM_HALF_WIDTH);
                const midRms = errorRms(mid, 2 * SEAM_HALF_WIDTH);
                // Which side of the seam carries the error: the end of the first loop or the start of the second.
                const profileDb = [-2048, -1536, -1024, -512, 0, 512, 1024, 1536].map((offset) =>
                    toDb(errorRms(rate + offset, 512) ** 2 / midRms ** 2)
                );
                reportMeasurement(
                    `vorbis seam profile ${rate} channel ${channel}`,
                    `error of 512-frame blocks from -2048 around the seam, re mid-loop (dB)=${profileDb.map((value) => value.toFixed(1)).join(', ')}`
                );
                const excessDb = toDb((seamRms * seamRms) / (midRms * midRms));
                // Gaplessness is "no inserted or missing frames at the seam", which a lag measures:
                // a gap or pad of k frames at either end moves the correlation peak to +-k, while
                // Vorbis start-up and end-of-stream coding error only lowers the peak's height. The
                // seam region and the second copy's start are checked separately, so a pad at the
                // start of the file and a gap at its end are each caught.
                const seamLag = correlationLag({
                    reference: ideal,
                    measured: played,
                    start: rate - SEAM_HALF_WIDTH,
                    length: 2 * SEAM_HALF_WIDTH,
                    maxLag: MAX_LAG,
                });
                const startLag = correlationLag({
                    reference: ideal,
                    measured: played,
                    start: rate,
                    length: 2 * SEAM_HALF_WIDTH,
                    maxLag: MAX_LAG,
                });
                reportMeasurement(
                    `vorbis gapless loop ${rate} channel ${channel}`,
                    `decoded length=${decoded.frames} seam lag=${seamLag} start-of-second-copy lag=${startLag} ` +
                        `seam rms=${dbFromAmplitude(seamRms).toFixed(2)} dBFS, ` +
                        `mid rms=${dbFromAmplitude(midRms).toFixed(2)} dBFS, seam minus mid=${excessDb.toFixed(2)} dB, ` +
                        `largest block=${Math.max(...profileDb).toFixed(2)} dB`
                );
                expect(seamLag).toBe(0);
                expect(startLag).toBe(0);
                expect(excessDb).toBeLessThanOrEqual(MAX_SEAM_EXCESS_DB);
                for (const blockDb of profileDb) {
                    expect(blockDb).toBeLessThanOrEqual(MAX_SEAM_EXCESS_DB);
                }
            }
        );
    });
});
