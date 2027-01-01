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

/** The formats whose file is turned down when it peaks above full scale, and so must share the set's gain. */
function scaledFormats(delivery: Delivery): readonly string[] {
    if (delivery.normalization !== 'off') {
        return [];
    }
    return delivery.formats.filter((format) => format !== 'wav' || !keepsOvers({}, delivery.bitDepth));
}

/** The highest sample this stem puts into any scaled file, measured at the rate and layout written. */
async function measureScaledPeak(
    source: ExportAudioSource,
    deliveries: readonly LaidOutDelivery[],
    checkCancelled: () => void
): Promise<number> {
    const measured = new Set<string>();
    let peak = 0;
    for (const delivery of deliveries) {
        for (const format of scaledFormats(delivery)) {
            const sampleRate = resolveDeliveryRate(format, delivery.sampleRate);
            const layout = `${sampleRate}:${delivery.channels}`;
            if (measured.has(layout)) {
                continue;
            }
            measured.add(layout);
            const { source: prepared } = await prepareDeliveryTarget({
                source,
                target: { ...delivery, sampleRate },
                checkCancelled,
            });
            peak = Math.max(peak, (prepared.samplePeak ?? 0) * (prepared.gain ?? 1));
        }
    }
    return peak;
}

/**
 * A stem export's two steps. Every stem is held on disk as it renders, then all are written with the
 * peak of the whole set, so one gain turns them down and they still add up to the mix. A plan with no
 * scaled file (only 32-bit float WAV, or only loudness-normalised) writes each stem as it arrives.
 */
export function createStemSet(input: {
    deliveries: readonly Delivery[];
    layOut: (source: ExportAudioSource) => readonly LaidOutDelivery[];
    write: (source: ExportAudioSource, stem: HeldStem) => Promise<void>;
    checkCancelled: () => void;
}) {
    const holds = input.deliveries.some((delivery) => scaledFormats(delivery).length > 0);
    let spool: Awaited<ReturnType<typeof openStemSpool>> | undefined;
    const held: { stem: HeldStem; spooled: Awaited<ReturnType<NonNullable<typeof spool>['write']>> }[] = [];
    let setPeak = 0;

    return {
        /** Whether stems wait for the whole set before any file is written. */
        holds,
        /** Call before the first stem renders: refuses a set that cannot fit on disk, and opens the spool. */
        async plan(shape: { stemCount: number; frameCount: number; channelCount: number }): Promise<void> {
            input.checkCancelled();
            await sweepAbandonedStemSpools();
            if (holds) {
                await assertStemSpoolSpace(shape.stemCount * shape.frameCount * shape.channelCount);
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
            const peak = await measureScaledPeak(source, input.layOut(source), input.checkCancelled);
            setPeak = Math.max(setPeak, peak);
            held.push({ stem, spooled: await spool.write(source) });
        },
        /** Write every held stem, one in memory at a time. */
        async writeHeld(): Promise<void> {
            for (const { stem, spooled } of held) {
                input.checkCancelled();
                const source = await spooled.read();
                await input.write({ ...source, setPeak }, stem);
                try {
                    await spooled.remove();
                } catch (error) {
                    // The stem is written; disposal tries the file again, and the sweep after that.
                    logger.debug(`Temporary file of stem ${stem.name} was not removed`, error);
                }
            }
        },
        async dispose(): Promise<void> {
            const open = spool;
            spool = undefined;
            await open?.dispose();
        },
    };
}
