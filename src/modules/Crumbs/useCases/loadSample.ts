/**
 * Orchestrate loading a sample into the crumbs engine.
 * Calls the native backend, updates stores with metadata and waveform.
 */

import { logger } from '#/infra/logger/appLogger';
import { basename_from_path } from '#/utils/path-basename';

import { getCrumbsDroppedSampleWrites } from '../repositories/crumbsBridge/getCrumbsDroppedSampleWrites';
import { getWaveformPeaks } from '../repositories/crumbsBridge/getWaveformPeaks';
import { loadSample } from '../repositories/crumbsBridge/loadSample';
import {
    isCrumbsProjectRetirementPending,
    readCrumbsProjectRetirementGeneration,
    waitForCrumbsProjectRetirementChange,
} from '../stores/crumbsProjectRetirement';
import { crumbsSampleProjectAccess } from '../stores/crumbsSampleProjectAccess';
import { crumbsStore, setActiveSample, setLoading, setReadingWaveform, setWaveformPeaks } from '../stores/crumbsStore';
import { currentNativeOpening } from '../stores/nativeOpeningWitness';
import { beginCrumbsSampleLoad, isLatestCrumbsSampleLoad } from '../stores/sampleLoadGate';

import type { CrumbsLoadResult, SampleCategory, SampleMeta } from '../models/CrumbsTypes';

/** The backend's level-0 mipmap block size (`MIPMAP_BASE_BLOCK` in daw-dsp). */
const MIPMAP_BASE_BLOCK = 64;

/** The sampler screen's width in CSS pixels, for a caller that measures none. */
const SCREEN_WAVEFORM_WIDTH = 1168;

/** The backend's `channel` argument: the left channel's pairs, or each bin's left pair followed by its right. */
const LEFT_CHANNEL = 0;
const BOTH_CHANNELS = 2;

const KNOWN_CATEGORIES: ReadonlySet<SampleCategory> = new Set<SampleCategory>([
    'percussive',
    'tonal',
    'loop',
    'unknown',
]);

/**
 * Narrow the backend's free-form category string to the {@link SampleCategory}
 * union at the IPC boundary. A category the frontend doesn't recognise (e.g. a
 * value added to the Rust classifier ahead of the TS union) is coerced to
 * `'unknown'` rather than silently widening `SampleMeta.category` to an
 * arbitrary string — which would otherwise leak through `categoryToMode`'s
 * default branch and render an invalid `<select>` value.
 */
function toSampleCategory(category: string): SampleCategory {
    return KNOWN_CATEGORIES.has(category as SampleCategory) ? (category as SampleCategory) : 'unknown';
}

/**
 * Choose the mipmap level whose resolution best matches a target display width,
 * mirroring the backend's `select_level`. Level N holds one peak pair per
 * `64 × 2^N` frames; we want ~2 pairs per pixel. Returning a width-derived level
 * instead of a hard-coded `0` keeps the IPC payload O(width) rather than
 * O(frameCount) — a ~60s recording at 48kHz is ~2.9M frames, ~45k level-0 pairs,
 * versus ~1.4k pairs at the level chosen for a 1168px screen.
 */
function selectMipmapLevel(frameCount: number, targetWidth: number): number {
    if (frameCount <= 0 || targetWidth <= 0) {
        return 0;
    }

    // Coarsest valid level: level-0 has ceil(frameCount / block) pairs, and each
    // level halves the pair count until a single pair remains. Clamp to this so
    // we never request a level the backend would reject as out of range.
    const level0Pairs = Math.ceil(frameCount / MIPMAP_BASE_BLOCK);
    const maxLevel = level0Pairs <= 1 ? 0 : Math.ceil(Math.log2(level0Pairs));

    const desiredPairs = targetWidth * 2;
    const framesPerPairNeeded = frameCount / Math.max(desiredPairs, 1);

    // Finest level whose blocks are at least as coarse as needed (== backend).
    for (let level = 0; level <= maxLevel; level++) {
        const framesPerPair = MIPMAP_BASE_BLOCK * 2 ** level;
        if (framesPerPair >= framesPerPairNeeded) {
            return level;
        }
    }

    return maxLevel;
}

/** One min/max pair per bin covering both channels. */
function mergeStereoPeaks(interleaved: number[]): number[] {
    const merged: number[] = [];
    for (let index = 0; index + 3 < interleaved.length; index += 4) {
        const [leftMin = 0, leftMax = 0, rightMin = 0, rightMax = 0] = interleaved.slice(index, index + 4);
        merged.push(Math.min(leftMin, rightMin), Math.max(leftMax, rightMax));
    }
    return merged;
}

async function readDisplayPeaks(instanceId: string, result: CrumbsLoadResult, level: number): Promise<number[]> {
    if (result.channels < 2) {
        return getWaveformPeaks(instanceId, result.sampleId, level, LEFT_CHANNEL);
    }
    const interleaved = await getWaveformPeaks(instanceId, result.sampleId, level, BOTH_CHANNELS);
    return mergeStereoPeaks(interleaved);
}

function warnAboutSkippedAudioPackets(result: CrumbsLoadResult): void {
    if (!(result.decodeWarningCount > 0)) {
        return;
    }
    const packetLabel = result.decodeWarningCount === 1 ? 'packet' : 'packets';
    logger.warn(
        `Sample imported after skipping ${String(result.decodeWarningCount)} corrupt audio ${packetLabel}:`,
        result.decodeWarnings
    );
}

async function publishSampleDetails(
    instanceId: string,
    result: CrumbsLoadResult,
    targetWidth: number,
    ownsPublication: () => boolean
): Promise<void> {
    // The pool refuses writes past its fixed bound as a counted no-op, so
    // an exhausted instance accepts the load on the command side and then
    // silently drops it on the audio side. Reading the refusal count here
    // turns that into a warning instead of a sample that never sounds.
    // The count lags the drain by up to one block, so a load that itself
    // trips the bound may surface on the next load — fine for a warning.
    try {
        const droppedWrites = await getCrumbsDroppedSampleWrites(instanceId);
        if (!ownsPublication()) {
            return;
        }
        if (droppedWrites > 0) {
            logger.warn(
                `Crumbs sample pool for ${instanceId} refused ${String(droppedWrites)} write(s): ` +
                    'the per-instance sample budget is exhausted and new samples are not landing. ' +
                    'Reload the project to reset the pool.'
            );
        }
    } catch {
        // The warning is best-effort telemetry; a failed read must not
        // fail the load that already succeeded.
    }
    if (!ownsPublication()) {
        return;
    }

    // Load waveform peaks for display at a level sized to the canvas, not the
    // recording length (avoids an enormous IPC payload for long samples).
    try {
        const level = selectMipmapLevel(result.frameCount, targetWidth);
        const peaks = await readDisplayPeaks(instanceId, result, level);
        if (!ownsPublication()) {
            return;
        }
        setWaveformPeaks(instanceId, peaks);
    } catch (error) {
        if (!ownsPublication()) {
            return;
        }
        logger.warn('Waveform peak loading failed:', error);
    }
}

/** Marks `meta`'s waveform as pending for as long as `read` runs. */
async function whileReadingWaveform(instanceId: string, meta: SampleMeta, read: () => Promise<void>): Promise<void> {
    setReadingWaveform(instanceId, true);
    await read();
    // Keyed on the sample, not on ownership: a load that lost the device still ends its own
    // read, or the sample it left in the store would read as pending for good.
    if (crumbsStore.value?.[instanceId]?.activeSample === meta) {
        setReadingWaveform(instanceId, false);
    }
}

function toSampleMeta(result: CrumbsLoadResult, filePath: string): SampleMeta {
    return {
        sampleId: result.sampleId,
        sampleRate: result.sampleRate,
        channels: result.channels,
        frameCount: result.frameCount,
        durationSecs: result.durationSecs,
        detectedRoot: result.detectedRoot,
        detectedBpm: result.detectedBpm,
        category: toSampleCategory(result.category),
        filePath,
        fileName: basename_from_path(filePath),
    };
}

type ProjectRetirementWaitInput = {
    instanceId: string;
    isCurrentOwner: () => boolean;
    ownsPublication: () => boolean;
    hasRetirementAdvanced: () => boolean;
};

async function waitOutProjectRetirement({
    instanceId,
    isCurrentOwner,
    ownsPublication,
    hasRetirementAdvanced,
}: ProjectRetirementWaitInput): Promise<boolean> {
    while (isCrumbsProjectRetirementPending()) {
        await waitForCrumbsProjectRetirementChange();
        if (!isCurrentOwner() || hasRetirementAdvanced()) {
            if (ownsPublication()) {
                setLoading(instanceId, false);
            }
            return false;
        }
    }
    return true;
}

export async function loadSampleFromPath(
    instanceId: string,
    filePath: string,
    targetWidth: number = SCREEN_WAVEFORM_WIDTH
): Promise<(() => SampleCategory | undefined) | undefined> {
    const captureOwner = crumbsSampleProjectAccess.current;
    const owner = captureOwner?.(instanceId);
    if (!captureOwner || owner === null || owner === undefined) {
        return undefined;
    }
    const sequence = beginCrumbsSampleLoad(instanceId);
    const startRetirementGeneration = readCrumbsProjectRetirementGeneration();
    const isCurrentOwner = (): boolean =>
        crumbsSampleProjectAccess.current === captureOwner && captureOwner(instanceId) === owner;
    const isCurrentLoad = (): boolean => isCurrentOwner() && isLatestCrumbsSampleLoad(instanceId, sequence);
    const hasRetirementAdvanced = (): boolean => readCrumbsProjectRetirementGeneration() !== startRetirementGeneration;
    const canDispatch = (): boolean => isCurrentLoad() && !hasRetirementAdvanced();
    let acceptedSample: SampleMeta | undefined;
    const ownsPublication = (): boolean =>
        isCurrentLoad() &&
        (acceptedSample === undefined || crumbsStore.value?.[instanceId]?.activeSample === acceptedSample);
    setLoading(instanceId, true);

    try {
        if (isCrumbsProjectRetirementPending()) {
            const retirementSettled = await waitOutProjectRetirement({
                instanceId,
                isCurrentOwner,
                ownsPublication,
                hasRetirementAdvanced,
            });
            if (!retirementSettled) {
                return undefined;
            }
        }
        if (!canDispatch()) {
            return undefined;
        }
        const opening = currentNativeOpening(instanceId);
        if (opening && !(await opening)) {
            if (ownsPublication()) {
                setLoading(instanceId, false);
            }
            return undefined;
        }
        if (!canDispatch()) {
            return undefined;
        }
        setLoading(instanceId, true);
        const result = await loadSample(instanceId, filePath);
        // Last-started-wins, the Levain bridge's load-sequence law: a decode
        // that finishes after a newer load for this device started must not
        // win the store or the document — otherwise a peer's long file landing
        // after the local user's short pick silently reverts the pick. The
        // superseded load bows out quietly; its successor already owns the
        // loading flag, the store and the persistence commit.
        if (!isCurrentLoad()) {
            return undefined;
        }

        warnAboutSkippedAudioPackets(result);

        const meta = toSampleMeta(result, filePath);

        if (!isCurrentLoad()) {
            return undefined;
        }
        acceptedSample = meta;
        setActiveSample(instanceId, meta);
        if (!ownsPublication()) {
            return undefined;
        }

        await whileReadingWaveform(instanceId, meta, () =>
            publishSampleDetails(instanceId, result, targetWidth, ownsPublication)
        );

        if (!ownsPublication()) {
            return undefined;
        }
        setLoading(instanceId, false);
        // The caller reads this after its await, when another load may already own the device.
        return () => (ownsPublication() ? meta.category : undefined);
    } catch (error) {
        // A superseded load's failure leaves the loading flag to its
        // successor, which is still in flight.
        if (ownsPublication()) {
            setLoading(instanceId, false);
        }
        if (!isCurrentOwner()) {
            return undefined;
        }
        throw error;
    }
}
