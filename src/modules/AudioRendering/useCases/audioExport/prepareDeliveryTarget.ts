import { createIntegratedLoudnessAccumulator } from '#/utils/audioMetering/measureIntegratedLoudness';
import { createTruePeakAccumulator } from '#/utils/audioMetering/measureTruePeak';

import { type ExportAudioSource } from '../../models/ExportAudioSource';
import { createDeliveryPcmSource } from '../../repositories/audioEncoders/createDeliveryPcmSource';
import { readExportPcmBlock } from '../../repositories/audioEncoders/readExportPcmBlock';
import { normalizeExportBuffer } from '../normalizeExportBuffer';

function includeFiniteSamples(peak: number, channels: readonly Float32Array[]): number {
    for (const channel of channels) {
        for (const sample of channel) {
            if (Number.isFinite(sample)) {
                peak = Math.max(peak, Math.abs(sample));
            }
        }
    }
    return peak;
}

function createPreparedSource(
    source: ReturnType<typeof createDeliveryPcmSource>,
    levels: Pick<ExportAudioSource, 'samplePeak' | 'setPeak' | 'gain' | 'normalized'>
): ExportAudioSource {
    const shape = {
        length: source.length,
        numberOfChannels: source.numberOfChannels,
        sampleRate: source.sampleRate,
        ...levels,
    };
    const readChannels = source.readChannels;
    const getChannelData = source.getChannelData;
    if (!readChannels && !getChannelData) {
        throw new Error('Delivery PCM reader is unavailable.');
    }
    if (readChannels) {
        return { ...shape, readChannels: (start, length) => readChannels.call(source, start, length) };
    }
    return {
        ...shape,
        getChannelData: (channel) => {
            if (!getChannelData) {
                throw new Error('Delivery PCM reader is unavailable.');
            }
            return getChannelData.call(source, channel);
        },
    };
}

/** Hand every block of the converted PCM to `meter`, keeping cancel and the UI alive. */
async function replayInBlocks(
    source: ReturnType<typeof createDeliveryPcmSource>,
    checkCancelled: () => void,
    meter: (channels: readonly Float32Array[]) => void
): Promise<void> {
    let blocks = 0;
    for (let start = 0; start < source.length; start += 4096) {
        checkCancelled();
        meter(readExportPcmBlock({ source, start, length: Math.min(4096, source.length - start) }));
        // Real tasks let cancellation/UI events run, bounded independently of programme length.
        if (++blocks % 4 === 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
            checkCancelled();
        }
    }
    checkCancelled();
}

async function meterDeliverySource(input: {
    source: ReturnType<typeof createDeliveryPcmSource>;
    sourceGain: number;
    target: { normalization: 'off' | 'r128'; targetLufs: number; ceilingDbTp: number };
    existingSetPeak: number | undefined;
    checkCancelled: () => void;
}) {
    const { source, sourceGain, target, existingSetPeak, checkCancelled } = input;
    let samplePeak: number | undefined;
    const truePeak = createTruePeakAccumulator(source.numberOfChannels);
    const replay = async (relativeGatePower?: number) => {
        let loudness: ReturnType<typeof createIntegratedLoudnessAccumulator> | undefined;
        if (target.normalization === 'r128') {
            loudness = createIntegratedLoudnessAccumulator({
                numberOfChannels: source.numberOfChannels,
                sampleRate: source.sampleRate,
                relativeGatePower,
            });
        }
        await replayInBlocks(source, checkCancelled, (channels) => {
            if (relativeGatePower === undefined) {
                samplePeak = includeFiniteSamples(samplePeak ?? 0, channels);
            }
            if (loudness) {
                let measured: readonly Float32Array[];
                if (sourceGain === 1) {
                    measured = channels;
                } else {
                    measured = channels.map((channel) => Float32Array.from(channel, (sample) => sample * sourceGain));
                }
                loudness.push(measured);
                if (relativeGatePower === undefined) {
                    truePeak.push(measured);
                }
            }
        });
        return loudness;
    };
    // A normalised file answers to its own loudness target, never to the set it travels with.
    const setPeak = target.normalization === 'off' ? existingSetPeak : undefined;
    checkCancelled();
    let first: Awaited<ReturnType<typeof replay>>;
    if (setPeak === undefined) {
        samplePeak = 0;
        first = await replay();
    }
    const second = first ? await replay(first.relativeGatePower()) : undefined;
    let normalization: ReturnType<typeof normalizeExportBuffer> | undefined;
    if (second) {
        normalization = normalizeExportBuffer({
            buffer: source,
            apply: false,
            targetLufs: target.targetLufs,
            ceilingDbTp: target.ceilingDbTp,
            measurements: { integratedLufs: second.integratedLufs(), truePeak: truePeak.finish() },
        });
    }
    return { samplePeak, setPeak, normalization };
}

/**
 * Meter converted target PCM in bounded blocks, then use the existing single-gain law. This is where a
 * file's peak is measured: after rate and channel conversion, before gain and dither. An un-normalised
 * source that carries a `setPeak` is not read at all, since its gain can only answer to that.
 */
export async function prepareDeliveryTarget(input: {
    source: ExportAudioSource;
    target: {
        sampleRate: number;
        channels: number;
        normalization: 'off' | 'r128';
        targetLufs: number;
        ceilingDbTp: number;
    };
    precomputedNormalization?: {
        measuredLufs: number | null;
        measuredTruePeakDbTp: number | null;
        appliedGain: number;
        limitedByCeiling: boolean;
        setPeak: number;
    };
    checkCancelled: () => void;
}) {
    const { target, precomputedNormalization, checkCancelled } = input;
    const source = createDeliveryPcmSource({
        source: input.source,
        sampleRate: target.sampleRate,
        channels: target.channels,
    });
    const sourceGain = source.gain ?? 1;
    if (!Number.isFinite(sourceGain) || sourceGain < 0) {
        throw new Error('Invalid delivery PCM gain.');
    }
    if (target.normalization === 'r128' && precomputedNormalization) {
        checkCancelled();
        return {
            source: createPreparedSource(source, {
                samplePeak: undefined,
                setPeak: precomputedNormalization.setPeak,
                gain: sourceGain * precomputedNormalization.appliedGain,
                normalized: true,
            }),
            normalization: {
                measuredLufs: precomputedNormalization.measuredLufs,
                measuredTruePeakDbTp: precomputedNormalization.measuredTruePeakDbTp,
                appliedGain: precomputedNormalization.appliedGain,
                limitedByCeiling: precomputedNormalization.limitedByCeiling,
            },
        };
    }
    const { samplePeak, setPeak, normalization } = await meterDeliverySource({
        source,
        sourceGain,
        target,
        existingSetPeak: input.source.setPeak,
        checkCancelled,
    });
    // AudioBuffer's PCM access lives on its prototype and requires its original receiver.
    const prepared = createPreparedSource(source, {
        samplePeak,
        setPeak,
        gain: sourceGain * (normalization?.appliedGain ?? 1),
        normalized: target.normalization === 'r128',
    });
    return { source: prepared, normalization };
}
