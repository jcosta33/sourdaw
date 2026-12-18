// @vitest-environment node
/**
 * NIGHTLY-ONLY conformance suite for loudness normalisation of the export path.
 *
 * PR CI must not run it: it exports and meters several minutes of audio. The gate is off by
 * default, so a normal `pnpm test:run` collects zero cases here and loads no product code (the
 * product is imported inside `beforeAll`, behind the gate). The nightly job sets
 * `SOURDAW_EXPORT_CONFORMANCE=1`. To run it locally:
 *
 *   SOURDAW_EXPORT_CONFORMANCE=1 node scripts/resourceGuard.ts --profile focused --show-output -- \
 *       pnpm test:run src/modules/AudioRendering/useCases/audioExport/__tests__/exportConformance.loudness.spec.ts
 *
 * References.
 *   - EBU R 128 v4.0 (2020), "Loudness normalisation and permitted maximum level of audio
 *     signals". The lossless cases here are held to +-0.1 LU, the meter tolerance of EBU Tech
 *     3341 below. Clause h of R 128 permits +-1.0 LU where attaining the Target Level is not
 *     practically achievable, which bounds the lossy cases.
 *   - ITU-R BS.1770-5, "Algorithms to measure audio programme loudness and true-peak audio level":
 *     K-weighting, 400 ms blocks with 75% overlap, absolute gate -70 LUFS, relative gate -10 LU,
 *     and the 4x oversampled true peak.
 *   - EBU Tech 3341, "Loudness Metering: EBU Mode metering to supplement EBU R 128": the meter
 *     reads to within +-0.1 LU, and the true-peak meter to within +0.2/-0.4 dB (section 2.6).
 *     Its test case 1 (stereo 1 kHz sine, -23 dBFS per channel, 20 s) must read -23.0 LUFS and
 *     case 2 (the same at -33 dBFS) -33.0 LUFS, both +-0.1 LU. They anchor the meter used here,
 *     so a normalisation result can be trusted to the same +-0.1 LU.
 *
 * Every export measurement reads the WRITTEN file: the bytes `streamExport` committed, decoded
 * with the shipped symphonia decoder and metered with the product's own BS.1770 implementation
 * from `#/utils/audioMetering`. The programmes are built so that no export is limited by the
 * ceiling unless the case says so; each case also asserts `onLimited` accordingly.
 */
import { beforeAll, describe, expect, it } from 'vitest';

import {
    amplitudeFromDb,
    dbFromAmplitude,
    decodeBytes,
    deliveryTarget,
    exportBytes,
    loadShippedDecoder,
    pcmSource,
    pinkNoise,
    reportMeasurement,
    sine,
    type DecodedAudio,
    type DeliveryFormat,
    type ShippedDecoder,
} from './exportConformanceFixtures';

const RATE = 48000;
const TIMEOUT = 180_000;
const CEILING_DB_TP = -1;
// 24-bit quantisation (and dither) moves a peak near -1 dBFS by far less than 0.001 dB: one 24-bit LSB
// is 1.2e-7 of full scale, which is 1e-6 dB at -1 dBFS (0.89 of full scale). 0.01 dB leaves a tenfold
// margin over that and well under the +0.2 dB of the EBU Tech 3341 true-peak tolerance.
const TRUE_PEAK_SLACK_DB = 0.01;
const LOUDNESS_TOLERANCE_LU = 0.1;
const LOSSY_TOLERANCE_LU = 1.0;

// The product and its meters are loaded only here, and only when the gate is open.
async function loadProduct() {
    const [{ streamExport }, { measureIntegratedLoudness }, { measureTruePeak }, { useRealOggWorkerTransport }] =
        await Promise.all([
            import('../streamExport'),
            import('#/utils/audioMetering/measureIntegratedLoudness'),
            import('#/utils/audioMetering/measureTruePeak'),
            // Node has no Worker; this runs the real codec worker in process.
            import('../../../testing/oggCodecTestWorker'),
        ]);
    return { streamExport, measureIntegratedLoudness, measureTruePeak, useRealOggWorkerTransport };
}

function stereoSine(input: { dbfs: number; seconds: number }) {
    const channel = sine({
        amplitude: amplitudeFromDb(input.dbfs),
        hz: 1000,
        rate: RATE,
        frames: Math.round(input.seconds * RATE),
    });
    return [channel, channel.slice()];
}

/** Stereo pink-ish noise: `loudSeconds` at `loudDbfs` RMS, then `quietSeconds` at `quietDbfs`. */
function twoSectionNoise(input: { loudDbfs: number; quietDbfs: number; loudSeconds: number; quietSeconds: number }) {
    return [1, 2].map((channel) => {
        const loud = pinkNoise({
            frames: input.loudSeconds * RATE,
            rms: amplitudeFromDb(input.loudDbfs),
            seed: 0x1000 + channel,
        });
        const quiet = pinkNoise({
            frames: input.quietSeconds * RATE,
            rms: amplitudeFromDb(input.quietDbfs),
            seed: 0x2000 + channel,
        });
        const joined = new Float32Array(loud.length + quiet.length);
        joined.set(loud, 0);
        joined.set(quiet, loud.length);
        return joined;
    });
}

describe.runIf(process.env.SOURDAW_EXPORT_CONFORMANCE === '1')('export conformance: loudness', () => {
    let product: Awaited<ReturnType<typeof loadProduct>>;
    let decoder: ShippedDecoder;

    beforeAll(async () => {
        product = await loadProduct();
        decoder = await loadShippedDecoder();
    });

    function measure(audio: { planar: readonly Float32Array[]; frames: number; sampleRate: number }) {
        const lufs = product.measureIntegratedLoudness({
            channels: audio.planar,
            length: audio.frames,
            sampleRate: audio.sampleRate,
        });
        const truePeakDb = dbFromAmplitude(product.measureTruePeak({ channels: audio.planar, length: audio.frames }));
        if (lufs === null) {
            throw new Error('The decoded programme is below the loudness gate.');
        }
        return { lufs, truePeakDb };
    }

    /** Export `programme` normalised to `targetLufs`/`ceilingDbTp` as `format`; measure the decoded file. */
    async function exportAndMeasure(input: {
        programme: readonly Float32Array[];
        format: DeliveryFormat;
        bitDepth?: 16 | 24 | 32;
        mp3BitRate?: number;
        targetLufs: number;
    }) {
        const { bytes, limited } = await exportBytes({
            streamExport: product.streamExport,
            target: deliveryTarget({
                format: input.format,
                sampleRate: RATE,
                channels: 2,
                bitDepth: input.bitDepth,
                mp3BitRate: input.mp3BitRate,
                dither: { mode: 'tpdf', seed: 0x5eed },
                normalization: { targetLufs: input.targetLufs, ceilingDbTp: CEILING_DB_TP },
            }),
            source: pcmSource(input.programme, RATE),
            beforeExport: product.useRealOggWorkerTransport,
        });
        const decoded: DecodedAudio = decodeBytes(decoder, bytes);
        expect(decoded.channels).toBe(2);
        expect(decoded.sampleRate).toBe(RATE);
        return { limited, decoded, ...measure(decoded) };
    }

    describe('meter anchor (EBU Tech 3341 cases 1 and 2)', () => {
        // The published 20 s duration is kept; the meter is cheap enough at this length.
        it.each([
            { testCase: 1, dbfs: -23, expectedLufs: -23 },
            { testCase: 2, dbfs: -33, expectedLufs: -33 },
        ])(
            'reads a stereo 1 kHz sine at $dbfs dBFS per channel as $expectedLufs LUFS +-0.1 (case $testCase)',
            { timeout: TIMEOUT },
            ({ dbfs, expectedLufs }) => {
                const channels = stereoSine({ dbfs, seconds: 20 });
                const lufs = product.measureIntegratedLoudness({
                    channels,
                    length: channels[0]!.length,
                    sampleRate: RATE,
                });
                if (lufs === null) {
                    throw new Error('The anchor tone is below the loudness gate.');
                }
                reportMeasurement(`meter anchor ${dbfs} dBFS`, `${lufs.toFixed(3)} LUFS`);
                expect(Math.abs(lufs - expectedLufs)).toBeLessThanOrEqual(LOUDNESS_TOLERANCE_LU);
            }
        );
    });

    describe('normalisation lands on the target', () => {
        // Programme (i): a steady 1 kHz sine at -30 dBFS, far from the ceiling at every target.
        // Programme (ii): pink-ish noise, 10 s loud then 10 s that is 30 dB quieter. The quiet section
        // is above the -70 LUFS absolute gate, so only the -10 LU relative gate removes it: a
        // normaliser that skipped the relative gate would measure about 3 LU too low, apply about 3 dB
        // too much gain and land about 3 LU high.
        const sineProgramme = stereoSine({ dbfs: -30, seconds: 10 });
        const noiseProgramme = twoSectionNoise({ loudDbfs: -28, quietDbfs: -58, loudSeconds: 10, quietSeconds: 10 });
        const programmes = [
            { name: 'sine -30 dBFS', channels: sineProgramme },
            { name: 'two-section noise', channels: noiseProgramme },
        ];

        it.each(
            programmes.flatMap((programme) =>
                [-23, -16, -14].map((targetLufs) => ({
                    programme: programme.name,
                    channels: programme.channels,
                    targetLufs,
                }))
            )
        )(
            'writes a 24-bit 48 kHz stereo WAV of $programme at $targetLufs LUFS, true peak under -1 dBTP',
            { timeout: TIMEOUT },
            async ({ programme, channels, targetLufs }) => {
                const result = await exportAndMeasure({
                    programme: channels,
                    format: 'wav',
                    bitDepth: 24,
                    targetLufs,
                });
                reportMeasurement(
                    `normalise ${programme} -> ${targetLufs}`,
                    `integrated=${result.lufs.toFixed(3)} LUFS true peak=${result.truePeakDb.toFixed(3)} dBTP limited=${result.limited}`
                );
                expect(result.limited).toBe(false);
                expect(Math.abs(result.lufs - targetLufs)).toBeLessThanOrEqual(LOUDNESS_TOLERANCE_LU);
                expect(result.truePeakDb).toBeLessThanOrEqual(CEILING_DB_TP + TRUE_PEAK_SLACK_DB);
            }
        );

        it.each([
            { label: '16-bit WAV', format: 'wav' as const, bitDepth: 16 as const },
            { label: '16-bit FLAC', format: 'flac' as const, bitDepth: 16 as const },
        ])(
            'lands the two-section noise on -14 LUFS in a $label',
            { timeout: TIMEOUT },
            async ({ format, bitDepth, label }) => {
                const result = await exportAndMeasure({ programme: noiseProgramme, format, bitDepth, targetLufs: -14 });
                reportMeasurement(
                    `normalise ${label}`,
                    `integrated=${result.lufs.toFixed(3)} LUFS true peak=${result.truePeakDb.toFixed(3)} dBTP`
                );
                expect(Math.abs(result.lufs + 14)).toBeLessThanOrEqual(LOUDNESS_TOLERANCE_LU);
                expect(result.truePeakDb).toBeLessThanOrEqual(CEILING_DB_TP + TRUE_PEAK_SLACK_DB);
            }
        );
    });

    describe('the ceiling wins over the target', () => {
        it(
            'stops at -1 dBTP and reads below -9 LUFS for sparse full-crest clicks over quiet noise',
            { timeout: TIMEOUT },
            async () => {
                // Quiet noise at -40 dBFS RMS with a click every second at -12 dBFS: reaching -9 LUFS needs
                // about +30 dB of gain, which would put the clicks far above 0 dBFS.
                const seconds = 10;
                const clickAmplitude = amplitudeFromDb(-12);
                const programme = [3, 4].map((seed) => {
                    const channel = pinkNoise({
                        frames: seconds * RATE,
                        rms: amplitudeFromDb(-40),
                        seed: 0x3000 + seed,
                    });
                    for (let second = 0; second < seconds; second++) {
                        channel[second * RATE + 1000] = clickAmplitude;
                    }
                    return channel;
                });
                const result = await exportAndMeasure({ programme, format: 'wav', bitDepth: 24, targetLufs: -9 });
                reportMeasurement(
                    'ceiling wins',
                    `integrated=${result.lufs.toFixed(3)} LUFS true peak=${result.truePeakDb.toFixed(3)} dBTP limited=${result.limited}`
                );
                expect(result.limited).toBe(true);
                expect(result.truePeakDb).toBeLessThanOrEqual(CEILING_DB_TP + TRUE_PEAK_SLACK_DB);
                expect(result.truePeakDb).toBeGreaterThanOrEqual(CEILING_DB_TP - 0.1);
                expect(result.lufs).toBeLessThan(-9);
            }
        );
    });

    describe('lossy formats (a measured bound; true peak is reported, not asserted)', () => {
        // EBU R 128 v4.0 (2020), clause h: where attaining the Target Level is not achievable practically,
        // a tolerance of +-1.0 LU is permitted. Lossy coding changes the level after normalisation, so exact
        // normalisation is not achievable and that tolerance applies.
        // Baseline measured today: -0.59 LU for MP3 128 kbps and -0.45 LU for Vorbis, both low, because the
        // encoders' lowpass removes high-frequency energy that K-weighting counts. The true peak is logged
        // for a human to judge. MP3 decoding adds a codec delay and padding, which does not affect loudness.
        const noiseProgramme = twoSectionNoise({ loudDbfs: -28, quietDbfs: -58, loudSeconds: 10, quietSeconds: 10 });

        it.each([
            { label: 'MP3 128 kbps', format: 'mp3' as const, mp3BitRate: 128 },
            { label: 'Ogg Vorbis', format: 'ogg' as const, mp3BitRate: undefined },
        ])(
            'lands the two-section noise within 1.0 LU of -14 LUFS in $label',
            { timeout: TIMEOUT },
            async ({ format, mp3BitRate, label }) => {
                const result = await exportAndMeasure({
                    programme: noiseProgramme,
                    format,
                    mp3BitRate,
                    targetLufs: -14,
                });
                reportMeasurement(
                    `lossy ${label}`,
                    `integrated=${result.lufs.toFixed(3)} LUFS (${(result.lufs + 14).toFixed(3)} LU from target) ` +
                        `true peak=${result.truePeakDb.toFixed(3)} dBTP (ceiling ${CEILING_DB_TP}) ` +
                        `decoded frames=${result.decoded.frames} source frames=${noiseProgramme[0]!.length}`
                );
                expect(Math.abs(result.lufs + 14)).toBeLessThanOrEqual(LOSSY_TOLERANCE_LU);
            }
        );
    });
});
