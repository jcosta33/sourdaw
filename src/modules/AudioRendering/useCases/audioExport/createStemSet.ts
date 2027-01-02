import { logger } from '#/infra/logger/appLogger';

import { type ExportAudioSource } from '../../models/ExportAudioSource';
import { keepsOvers } from '../../repositories/audioEncoders/keepsOvers';
import { assertStemSpoolSpace } from '../../repositories/audioExport/assertStemSpoolSpace';
import { openStemSpool } from '../../repositories/audioExport/openStemSpool';
import { sweepAbandonedStemSpools } from '../../repositories/audioExport/sweepAbandonedStemSpools';

import { prepareDeliveryTarget } from './prepareDeliveryTarget';
import { resolveDeliveryRate } from './resolveDeliveryRate';

type Delivery = {
    formats: readonly string[];
    bitDepth: 16 | 24 | 32;
    normalization: 'off' | 'r128';
};
type LaidOutDelivery = Delivery & {
    sampleRate: number;
    channels: number;
    targetLufs: number;
    ceilingDbTp: number;
};
export type HeldStem = { name: string; stemId: string; index: number; total: number };
export type StemTargetNormalization = {
    measuredLufs: number | null;
    measuredTruePeakDbTp: number | null;
    appliedGain: number;
    limitedByCeiling: boolean;
    setPeak: number;
    limitedByStemPeak: boolean;
};

/** The formats whose file is turned down when it peaks above full scale, and so must share the set's gain. */
function scaledFormats(delivery: Delivery): readonly string[] {
    if (delivery.normalization !== 'off') {
        return [];
    }
    return delivery.formats.filter((format) => format !== 'wav' || !keepsOvers({}, delivery.bitDepth));
}

function normalizationTargetKey(target: {
    channels: number;
    sampleRate: number;
    targetLufs: number;
    ceilingDbTp: number;
}): string {
    return `${target.channels}:${target.sampleRate}:${target.targetLufs}:${target.ceilingDbTp}`;
}

function mixSpoolSlots(hasNormalized: boolean, stemCount: number): number {
    if (!hasNormalized || stemCount < 1) {
        return 0;
    }
    return stemCount === 1 ? 1 : 2;
}

async function measureStemLayouts(input: {
    source: ExportAudioSource;
    laidOut: readonly LaidOutDelivery[];
    unnormalizedSetPeak: number;
    maxStemPeakByLayout: Map<string, number>;
    checkCancelled: () => void;
}): Promise<number> {
    const { source, laidOut, maxStemPeakByLayout, checkCancelled } = input;
    let unnormalizedSetPeak = input.unnormalizedSetPeak;
    const peakByLayout = new Map<string, number>();

    const measureLayoutPeak = async (delivery: LaidOutDelivery, sampleRate: number): Promise<number> => {
        const layout = `${sampleRate}:${delivery.channels}`;
        const cached = peakByLayout.get(layout);
        if (cached !== undefined) {
            return cached;
        }
        const { source: prepared } = await prepareDeliveryTarget({
            source,
            target: { ...delivery, normalization: 'off', sampleRate },
            checkCancelled,
        });
        const peak = (prepared.samplePeak ?? 0) * (prepared.gain ?? 1);
        peakByLayout.set(layout, peak);
        return peak;
    };

    for (const delivery of laidOut) {
        if (delivery.normalization === 'off') {
            for (const format of scaledFormats(delivery)) {
                const sampleRate = resolveDeliveryRate(format, delivery.sampleRate);
                unnormalizedSetPeak = Math.max(unnormalizedSetPeak, await measureLayoutPeak(delivery, sampleRate));
            }
            continue;
        }
        for (const format of delivery.formats) {
            const sampleRate = resolveDeliveryRate(format, delivery.sampleRate);
            const layout = `${sampleRate}:${delivery.channels}`;
            const peak = await measureLayoutPeak(delivery, sampleRate);
            maxStemPeakByLayout.set(layout, Math.max(maxStemPeakByLayout.get(layout) ?? 0, peak));
        }
    }
    return unnormalizedSetPeak;
}

function buildStemTargetNormalization(
    normalization: Awaited<ReturnType<typeof prepareDeliveryTarget>>['normalization'],
    maxStemPeak: number
): StemTargetNormalization {
    if (!normalization) {
        return {
            measuredLufs: null,
            measuredTruePeakDbTp: null,
            appliedGain: 1,
            limitedByCeiling: false,
            setPeak: maxStemPeak,
            limitedByStemPeak: false,
        };
    }
    const setPeak = maxStemPeak * normalization.appliedGain;
    return {
        measuredLufs: normalization.measuredLufs,
        measuredTruePeakDbTp: normalization.measuredTruePeakDbTp,
        appliedGain: normalization.appliedGain,
        limitedByCeiling: normalization.limitedByCeiling,
        setPeak,
        limitedByStemPeak: !normalization.limitedByCeiling && setPeak > 1 && normalization.measuredLufs !== null,
    };
}

async function computeTargetNormalizations(input: {
    mix: ExportAudioSource;
    laidOut: readonly LaidOutDelivery[];
    maxStemPeakByLayout: ReadonlyMap<string, number>;
    targetNormalizations: Map<string, StemTargetNormalization>;
    checkCancelled: () => void;
}): Promise<void> {
    const { mix, laidOut, maxStemPeakByLayout, targetNormalizations, checkCancelled } = input;
    for (const delivery of laidOut) {
        if (delivery.normalization !== 'r128') {
            continue;
        }
        for (const format of delivery.formats) {
            const sampleRate = resolveDeliveryRate(format, delivery.sampleRate);
            const key = normalizationTargetKey({
                channels: delivery.channels,
                sampleRate,
                targetLufs: delivery.targetLufs,
                ceilingDbTp: delivery.ceilingDbTp,
            });
            if (targetNormalizations.has(key)) {
                continue;
            }
            const { normalization } = await prepareDeliveryTarget({
                source: mix,
                target: {
                    sampleRate,
                    channels: delivery.channels,
                    normalization: 'r128',
                    targetLufs: delivery.targetLufs,
                    ceilingDbTp: delivery.ceilingDbTp,
                },
                checkCancelled,
            });
            const maxStemPeak = maxStemPeakByLayout.get(`${sampleRate}:${delivery.channels}`) ?? 0;
            targetNormalizations.set(key, buildStemTargetNormalization(normalization, maxStemPeak));
        }
    }
}

type StemSpool = Awaited<ReturnType<typeof openStemSpool>>;
type HeldSpoolEntry = { stem: HeldStem; spooled: Awaited<ReturnType<StemSpool['write']>> };

async function writeHeldStems(input: {
    hasNormalized: boolean;
    hasScaledUnnormalized: boolean;
    unnormalizedSetPeak: number;
    spool: StemSpool | undefined;
    held: readonly HeldSpoolEntry[];
    layOut: (source: ExportAudioSource) => readonly LaidOutDelivery[];
    write: (source: ExportAudioSource, stem: HeldStem) => Promise<void>;
    maxStemPeakByLayout: ReadonlyMap<string, number>;
    targetNormalizations: Map<string, StemTargetNormalization>;
    checkCancelled: () => void;
}): Promise<void> {
    if (input.hasNormalized && input.held.length > 0 && input.spool) {
        const mix = await input.spool.readMix();
        if (mix) {
            await computeTargetNormalizations({
                mix,
                laidOut: input.layOut(mix),
                maxStemPeakByLayout: input.maxStemPeakByLayout,
                targetNormalizations: input.targetNormalizations,
                checkCancelled: input.checkCancelled,
            });
        }
    }
    for (const { stem, spooled } of input.held) {
        input.checkCancelled();
        const source = await spooled.read();
        let writtenSource = source;
        if (input.hasScaledUnnormalized) {
            writtenSource = { ...source, setPeak: input.unnormalizedSetPeak };
        }
        await input.write(writtenSource, stem);
        try {
            await spooled.remove();
        } catch (error) {
            // The stem is written; disposal tries the file again, and the sweep after that.
            logger.debug(`Temporary file of stem ${stem.name} was not removed`, error);
        }
    }
}

/**
 * A stem export's two steps. Every stem is held on disk as it renders, then all are written with the
 * gain or peak of the whole set, so one gain adjusts them and they still add up to the mix. A plan
 * with only un-normalised 32-bit float WAV holds nothing.
 */
export function createStemSet(input: {
    deliveries: readonly Delivery[];
    layOut: (source: ExportAudioSource) => readonly LaidOutDelivery[];
    write: (source: ExportAudioSource, stem: HeldStem) => Promise<void>;
    checkCancelled: () => void;
}) {
    const hasScaledUnnormalized = input.deliveries.some((delivery) => scaledFormats(delivery).length > 0);
    const hasNormalized = input.deliveries.some((delivery) => delivery.normalization === 'r128');
    const holds = hasScaledUnnormalized || hasNormalized;
    let spool: StemSpool | undefined;
    const held: HeldSpoolEntry[] = [];
    let unnormalizedSetPeak = 0;
    const maxStemPeakByLayout = new Map<string, number>();
    const targetNormalizations = new Map<string, StemTargetNormalization>();

    return {
        /** Whether stems wait for the whole set before any file is written. */
        holds,
        /** Precomputed mix-derived loudness normalization for a specific target, if any. */
        normalizationFor(target: {
            channels: number;
            sampleRate: number;
            targetLufs: number;
            ceilingDbTp: number;
        }): StemTargetNormalization | undefined {
            return targetNormalizations.get(normalizationTargetKey(target));
        },
        /** Call before the first stem renders: refuses a set that cannot fit on disk, and opens the spool. */
        async plan(shape: { stemCount: number; frameCount: number; channelCount: number }): Promise<void> {
            input.checkCancelled();
            await sweepAbandonedStemSpools();
            if (holds) {
                const mixSlots = mixSpoolSlots(hasNormalized, shape.stemCount);
                await assertStemSpoolSpace((shape.stemCount + mixSlots) * shape.frameCount * shape.channelCount);
                spool = await openStemSpool(input.checkCancelled);
            }
        },
        /** Take one borrowed stem; it is free again once this resolves. */
        async add(source: ExportAudioSource, stem: HeldStem): Promise<void> {
            if (!holds) {
                await input.write(source, stem);
                return;
            }
            if (!spool) {
                throw new Error('A stem set must be planned before it takes a stem.');
            }
            unnormalizedSetPeak = await measureStemLayouts({
                source,
                laidOut: input.layOut(source),
                unnormalizedSetPeak,
                maxStemPeakByLayout,
                checkCancelled: input.checkCancelled,
            });
            if (hasNormalized) {
                await spool.accumulateMix(source);
            }
            held.push({ stem, spooled: await spool.write(source) });
        },
        /** Write every held stem, one in memory at a time. */
        writeHeld: () =>
            writeHeldStems({
                hasNormalized,
                hasScaledUnnormalized,
                unnormalizedSetPeak,
                spool,
                held,
                layOut: input.layOut,
                write: input.write,
                maxStemPeakByLayout,
                targetNormalizations,
                checkCancelled: input.checkCancelled,
            }),
        async dispose(): Promise<void> {
            const open = spool;
            spool = undefined;
            await open?.dispose();
        },
    };
}
