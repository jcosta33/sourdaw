import { detectTempo } from '#/modules/AudioAnalysis/useCases';
import {
    decodeAudioFile,
    type openCachedAudioBufferHold,
    releasePreviewAudioBuffer,
} from '#/modules/AudioEngine/useCases';
import { getAssetTransfer } from '#/modules/Collaboration/useCases';
import { pickFiles } from '#/modules/Project/useCases';
import { DEFAULT_TEMPO_BPM, transportStore } from '#/modules/Transport/stores';
import { AUDIO_EXTENSION_ROSTER } from '#/utils/audioFileExtensions';

import { type StemImportRole } from '../../models/StemImportRole';

import { preparedStemImportCleanup } from './discardPreparedStemImportResources';

const MAX_SOURCE_BYTES_PER_STEM = 256 * 1024 * 1024;
const MAX_TOTAL_SOURCE_BYTES = 1024 * 1024 * 1024;
const MAX_DECODED_BYTES_PER_STEM = 256 * 1024 * 1024;
const MAX_TOTAL_DECODED_BYTES = 1024 * 1024 * 1024;
const MAX_DURATION_SECONDS_PER_STEM = 60 * 60;
const MAX_TOTAL_DURATION_SECONDS = 4 * 60 * 60;

const STEM_ROLES = [
    'kick',
    'snare',
    'hi-hat',
    'tom',
    'percussion',
    'bass',
    'guitar-left',
    'guitar-right',
    'keys',
    'synth',
    'lead-vocal',
    'backing-vocal',
    'fx',
    'other',
] as const;

function normalize(value: string): string {
    return value
        .toLocaleLowerCase()
        .replaceAll(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}

function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted === true) {
        throw new DOMException('Stem import preparation was cancelled.', 'AbortError');
    }
}

type PreparedStem = {
    stemId: string;
    sourceName: string;
    sourceTempo: number;
    durationSeconds: number;
    sourceBytes: number;
    decodedBytes: number;
    audioBufferId: string;
    assetHash?: string;
    assetLeaseId?: string;
};

function readValidatedProjectTempo(): number {
    const projectTempo = transportStore.value?.tempo ?? DEFAULT_TEMPO_BPM;
    // 20/999 are Transport's tempo-map bounds, owned by `MIN_TEMPO_MAP_TEMPO` /
    // `MAX_TEMPO_MAP_TEMPO` in `src/modules/Transport/models/TempoMap.ts`. They are
    // inlined rather than imported because models constants never cross module
    // boundaries (docs/architecture/03-typescript-module.md §4.1).
    if (!Number.isFinite(projectTempo) || projectTempo < 20 || projectTempo > 999) {
        throw new Error('The current project tempo is unavailable for stem alignment.');
    }
    return projectTempo;
}

function validateSelectedStemFiles(
    files: readonly File[],
    admitWork?: (input: { analysisCount: number; downloadBytes: number; storageBytes: number }) => boolean
): number {
    if (files.length < 2 || files.length > 32) {
        throw new Error('Select between 2 and 32 audio stems.');
    }
    if (new Set(files.map((file) => normalize(file.name))).size !== files.length) {
        throw new Error('Selected stem filenames must be unique.');
    }
    const totalSourceBytes = files.reduce((sum, file) => sum + file.size, 0);
    if (files.some((file) => file.size > MAX_SOURCE_BYTES_PER_STEM)) {
        throw new Error('Each selected stem must be 256 MiB or smaller.');
    }
    if (totalSourceBytes > MAX_TOTAL_SOURCE_BYTES) {
        throw new Error('The selected stem set must total 1 GiB or less.');
    }
    if (
        !admitWork?.({ analysisCount: files.length, downloadBytes: totalSourceBytes, storageBytes: totalSourceBytes })
    ) {
        throw new Error('The selected stem preparation exceeds the user budget.');
    }
    return readValidatedProjectTempo();
}

function isSafeStemTempo(tempo: number | null): tempo is number {
    // Same inlined tempo-map bounds as the project-tempo check above —
    // owner `src/modules/Transport/models/TempoMap.ts`
    // (`MIN_TEMPO_MAP_TEMPO`/`MAX_TEMPO_MAP_TEMPO`); models constants
    // stay inlined across module boundaries
    // (docs/architecture/03-typescript-module.md §4.1).
    return tempo !== null && Number.isFinite(tempo) && tempo >= 20 && tempo <= 999;
}

async function decodeAndValidateStem(
    file: File,
    totals: { decodedBytes: number; durationSeconds: number },
    signal?: AbortSignal,
    residencyHold?: ReturnType<typeof openCachedAudioBufferHold>
): Promise<PreparedStem> {
    throwIfAborted(signal);
    const decoded = await decodeAudioFile(file, residencyHold);
    if (signal?.aborted === true) {
        releasePreviewAudioBuffer(decoded.id);
        throwIfAborted(signal);
    }
    const decodedBytes = decoded.buffer.length * decoded.buffer.numberOfChannels * Float32Array.BYTES_PER_ELEMENT;
    totals.decodedBytes += decodedBytes;
    totals.durationSeconds += decoded.buffer.duration;
    if (decodedBytes > MAX_DECODED_BYTES_PER_STEM || totals.decodedBytes > MAX_TOTAL_DECODED_BYTES) {
        releasePreviewAudioBuffer(decoded.id);
        throw new Error('Decoded stem audio must stay within 256 MiB per stem and 1 GiB total.');
    }
    if (
        decoded.buffer.duration > MAX_DURATION_SECONDS_PER_STEM ||
        totals.durationSeconds > MAX_TOTAL_DURATION_SECONDS
    ) {
        releasePreviewAudioBuffer(decoded.id);
        throw new Error('Stem duration must stay within 1 hour per stem and 4 hours total.');
    }
    let sourceTempo: number | null;
    try {
        sourceTempo = detectTempo(decoded.id);
    } catch (error) {
        releasePreviewAudioBuffer(decoded.id);
        throw error;
    }
    if (!isSafeStemTempo(sourceTempo)) {
        releasePreviewAudioBuffer(decoded.id);
        throw new Error(`Could not determine a safe source tempo for "${file.name}".`);
    }
    return {
        stemId: `stem-${crypto.randomUUID()}`,
        sourceName: file.name,
        sourceTempo,
        durationSeconds: decoded.buffer.duration,
        sourceBytes: file.size,
        decodedBytes,
        audioBufferId: decoded.id,
    };
}

/**
 * Every stem is decoded into the audio cache before anything owns it, so the
 * caller's `residencyHold` retains each one through the rest of the decode loop
 * until the run's registration takes them over; without it the cache would
 * evict all but the newest stem whenever the cache is already full.
 */
export async function prepareStemImport(
    signal?: AbortSignal,
    admitWork?: (input: { analysisCount: number; downloadBytes: number; storageBytes: number }) => boolean,
    residencyHold?: ReturnType<typeof openCachedAudioBufferHold>
) {
    const files = await pickFiles({
        multiple: true,
        filters: [{ name: 'Audio stems', extensions: [...AUDIO_EXTENSION_ROSTER] }],
    });
    if (!files) {
        return { status: 'cancelled' as const };
    }
    const projectTempo = validateSelectedStemFiles(files, admitWork);
    const prepared: PreparedStem[] = [];
    const totals = { decodedBytes: 0, durationSeconds: 0 };
    try {
        for (const file of files) {
            const pendingStem = await decodeAndValidateStem(file, totals, signal, residencyHold);
            prepared.push(pendingStem);
            const assetTransfer = getAssetTransfer();
            if (!assetTransfer) {
                throw new Error('Durable project asset staging is unavailable');
            }
            const stagedAsset = await assetTransfer.stageDurableAsset(
                file,
                file.name,
                `asset-stage-${pendingStem.stemId}`,
                { protectAcrossTransfer: true }
            );
            Object.assign(pendingStem, {
                assetHash: stagedAsset.hash,
                assetLeaseId: stagedAsset.leaseId,
            });
            throwIfAborted(signal);
        }
    } catch (error) {
        await preparedStemImportCleanup.discardBestEffort(prepared, undefined, error);
        throw error;
    }

    return {
        status: 'prepared' as const,
        selectionId: `stem-selection-${crypto.randomUUID()}`,
        projectTempo,
        stems: prepared,
        allowedRoles: [...STEM_ROLES] as StemImportRole[],
    };
}
