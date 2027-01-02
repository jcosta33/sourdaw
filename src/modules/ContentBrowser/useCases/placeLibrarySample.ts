import { trackStore } from '#/modules/Arrangement/stores';
import {
    compileNewAudioTrackAction,
    createTrack,
    retainedCreation,
    stageClipAudioAsset,
} from '#/modules/Arrangement/useCases';
import {
    decodeAudioFile,
    discardDecodedAudioFileIfCurrent,
    getCachedAudioBuffer,
    openCachedAudioBufferHold,
    restoreUnpinnedAudioBuffersFromIdb,
} from '#/modules/AudioEngine/useCases';
import { getAssetTransfer, SharedAssetSizeError } from '#/modules/Collaboration/useCases';
import { executeAppActionBatch } from '#/modules/Command/useCases';
import {
    ensureFactorySampleBuffer,
    importedSampleLibrary,
    isImportedSampleId,
    rememberLibraryAssetMapping,
    resolveDroppedSampleFile,
} from '#/modules/SampleLibrary/useCases';
import { beatAtSecondsFromAnchor } from '#/modules/Transport/useCases';
import { isDesktopRuntime } from '#/utils/desktopRuntime';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { type SampleDragTiming } from '#/utils/sampleDragTiming';

import { planLibraryPlacementTiming } from './planLibraryPlacementTiming';

type LibrarySamplePayload = {
    name: string;
    id: string;
    path?: string;
    libraryRootId?: string;
    audioBufferId?: string;
    durationSeconds?: number;
    timing?: SampleDragTiming;
};

/** The clip lands on `trackId` when it names an audio track, else on a new audio track named after the sample. */
type LibrarySamplePlacement = { trackId?: string; startBeat: number };

type PlaceLibrarySampleInput = {
    sample: LibrarySamplePayload;
    placement: LibrarySamplePlacement;
    /** The project transition the placement belongs to; once it is no longer current nothing is written or reported. */
    authority: { isCurrent: () => boolean };
    /** Names the undo group of the placement after the gesture that made it. */
    origin: 'timeline-drop' | 'browser-add';
    /** Read the Raw placement tempo when the sample's length becomes known. */
    readTempo: () => number;
};

export const LIBRARY_SAMPLE_MALFORMED_MESSAGE = 'Could not place the dropped sample — its metadata was malformed.';

const BATCH_NAMING: Record<PlaceLibrarySampleInput['origin'], { groupIdPrefix: string; groupLabelPrefix: string }> = {
    'timeline-drop': { groupIdPrefix: 'timeline-drop', groupLabelPrefix: 'Drop sample' },
    'browser-add': { groupIdPrefix: 'browser-add', groupLabelPrefix: 'Add sample' },
};

type CreationBatchAction = Parameters<typeof executeAppActionBatch>[0][number];
type AssetTransfer = ReturnType<typeof getAssetTransfer>;
type Authority = PlaceLibrarySampleInput['authority'];
type AudioHold = ReturnType<typeof openCachedAudioBufferHold>;

/** A sample made ready to place: its audio, length, and the resources held until the clip commits or fails. */
type PreparedSample = {
    audioBuffer: AudioBuffer;
    audioBufferId: string;
    durationBeats: number;
    assetHash?: string;
    assetLeaseId?: string;
    getAssetRefusal?: () => string | null;
    releaseAsset?: () => void;
    promoteAsset?: () => boolean;
    assetWarning?: string;
    decodedAudioBufferId?: string;
    rememberRawFileBinding?: () => Promise<boolean>;
};

/** `abandoned` means the failure was already reported and its resources released. */
type Preparation = { status: 'ready'; prepared: PreparedSample } | { status: 'abandoned' };

const ABANDONED: Preparation = { status: 'abandoned' };

type AudioTargetPlan = { trackId: string; newTrack: ReturnType<typeof createTrack> | undefined };

function resolveAudioTarget(placement: LibrarySamplePlacement, name: string): AudioTargetPlan | null {
    if (placement.trackId) {
        const target = trackStore.value?.tracks.find((candidate) => candidate.id === placement.trackId);
        return target?.kind === 'audio' ? { trackId: placement.trackId, newTrack: undefined } : null;
    }
    const track = createTrack({ name, kind: 'audio' });
    return { trackId: track.id, newTrack: track };
}

function beatsForSeconds(seconds: number, timing: SampleDragTiming | undefined, readTempo: () => number): number {
    if (timing?.mode === 'sync') {
        return beatAtSecondsFromAnchor([], 0, seconds, timing.sourceBpm);
    }
    return Math.max(1, Math.ceil((seconds / 60) * readTempo()));
}

function releasePrepared(prepared: PreparedSample, assetTransfer: AssetTransfer): void {
    if (prepared.assetLeaseId) {
        if (prepared.releaseAsset) {
            prepared.releaseAsset();
        } else {
            assetTransfer?.releaseStagedAsset(prepared.assetLeaseId);
        }
    }
    if (prepared.decodedAudioBufferId) {
        discardDecodedAudioFileIfCurrent(prepared.decodedAudioBufferId, prepared.audioBuffer);
    }
}

function notifyIfCurrent(authority: Authority, message: string): void {
    if (authority.isCurrent()) {
        notifyUser(message, 'error');
    }
}

// Cached samples — factory content and already-decoded imports — have no file
// to re-read, so their PCM is encoded and staged here: the hash a receiving
// peer requests and verifies the bytes against (#3759).
async function prepareCachedSample(
    sample: LibrarySamplePayload,
    audioBufferId: string,
    buffer: AudioBuffer,
    authority: Authority,
    readTempo: () => number
): Promise<Preparation> {
    return stagePreparedSample(
        sample,
        {
            audioBuffer: buffer,
            audioBufferId,
            durationBeats: beatsForSeconds(buffer.duration, sample.timing, readTempo),
        },
        authority
    );
}

async function stagePreparedSample(
    sample: LibrarySamplePayload,
    decoded: PreparedSample,
    authority: Authority
): Promise<Preparation> {
    try {
        const staged = await stageClipAudioAsset(decoded.audioBuffer, sample.name);
        return {
            status: 'ready',
            prepared: {
                ...decoded,
                assetHash: staged?.hash,
                assetLeaseId: staged?.leaseId,
                getAssetRefusal: staged?.getRefusal,
                releaseAsset: staged?.release,
                promoteAsset: staged?.promote,
                assetWarning: staged?.warning,
            },
        };
    } catch (error) {
        notifyIfCurrent(
            authority,
            error instanceof SharedAssetSizeError
                ? error.message
                : `Failed to import "${sample.name}" — asset registration failed`
        );
        return ABANDONED;
    }
}

async function stageDecodedFile(
    sample: LibrarySamplePayload,
    file: File,
    decoded: PreparedSample,
    authority: Authority,
    assetTransfer: AssetTransfer
): Promise<Preparation> {
    try {
        const stagedAsset = await assetTransfer?.stageLocalAsset(file, file.name);
        const prepared: PreparedSample = {
            ...decoded,
            assetHash: stagedAsset?.hash,
            assetLeaseId: stagedAsset?.leaseId,
        };
        if (stagedAsset && sample.libraryRootId && sample.path) {
            const hash = stagedAsset.hash;
            const sampleId = sample.id;
            const libraryRootId = sample.libraryRootId;
            const relativePath = sample.path;
            prepared.rememberRawFileBinding = () =>
                rememberLibraryAssetMapping({
                    hash,
                    sampleId,
                    libraryRootId,
                    relativePath,
                    isCurrent: () => authority.isCurrent(),
                });
        }
        return { status: 'ready', prepared };
    } catch {
        releasePrepared(decoded, assetTransfer);
        notifyIfCurrent(authority, `Failed to import "${sample.name}" — asset registration failed`);
        return ABANDONED;
    }
}

async function decodeLibraryFile(
    sample: LibrarySamplePayload,
    file: File,
    authority: Authority,
    readTempo: () => number,
    hold: AudioHold
): Promise<PreparedSample | null> {
    try {
        const result = await decodeAudioFile(file, hold, { shouldContinue: () => authority.isCurrent() });
        return {
            audioBuffer: result.buffer,
            audioBufferId: result.id,
            decodedAudioBufferId: result.id,
            durationBeats: beatsForSeconds(result.buffer.duration, sample.timing, readTempo),
        };
    } catch {
        notifyIfCurrent(authority, `"${sample.name}" could not be decoded — the file may be DRM-protected or corrupt.`);
        return null;
    }
}

// The sample must survive read → decode → stage before anything is written to
// the project (#3756): any failure explains itself and leaves the project
// untouched instead of placing a clip with no audio behind it.
async function prepareLibraryFileSample(
    sample: LibrarySamplePayload,
    authority: Authority,
    assetTransfer: AssetTransfer,
    readTempo: () => number,
    hold: AudioHold
): Promise<Preparation> {
    if (!sample.libraryRootId || !sample.path) {
        notifyIfCurrent(authority, `Could not access "${sample.name}" — audio buffer is not available.`);
        return ABANDONED;
    }
    try {
        const resolvedSampleFile = await resolveDroppedSampleFile({
            libraryRootId: sample.libraryRootId,
            relativePath: sample.path,
            fallbackName: sample.name,
        });
        if (resolvedSampleFile.status !== 'resolved') {
            notifyIfCurrent(
                authority,
                `Could not access "${sample.name}" — its library folder is no longer available.`
            );
            return ABANDONED;
        }
        if (!authority.isCurrent()) {
            return ABANDONED;
        }
        const { file } = resolvedSampleFile;
        const decoded = await decodeLibraryFile(sample, file, authority, readTempo, hold);
        if (!decoded) {
            return ABANDONED;
        }
        if (!authority.isCurrent()) {
            releasePrepared(decoded, assetTransfer);
            return ABANDONED;
        }
        return await stageDecodedFile(sample, file, decoded, authority, assetTransfer);
    } catch {
        notifyIfCurrent(
            authority,
            `Could not access "${sample.name}" — the file may have moved or folder permissions were revoked.`
        );
        return ABANDONED;
    }
}

async function prepareImportedSample({
    sample,
    authority,
    assetTransfer,
    readTempo,
    hold,
}: {
    sample: LibrarySamplePayload;
    authority: Authority;
    assetTransfer: AssetTransfer;
    readTempo: () => number;
    hold: AudioHold;
}): Promise<Preparation> {
    let file: File | null;
    try {
        file = await importedSampleLibrary().read(sample.id);
    } catch {
        notifyIfCurrent(authority, `Could not read "${sample.name}" from your imported library.`);
        return ABANDONED;
    }
    if (!authority.isCurrent()) {
        return ABANDONED;
    }
    if (!file) {
        notifyIfCurrent(authority, `Could not find "${sample.name}" in your imported library.`);
        return ABANDONED;
    }
    const decoded = await decodeLibraryFile(sample, file, authority, readTempo, hold);
    if (!decoded) {
        return ABANDONED;
    }
    if (!authority.isCurrent()) {
        releasePrepared(decoded, assetTransfer);
        return ABANDONED;
    }
    const result = await stagePreparedSample(sample, decoded, authority);
    if (result.status === 'abandoned') {
        releasePrepared(decoded, assetTransfer);
        return result;
    }
    return result;
}

type SampleRestoration = {
    initiallyUncached: boolean;
    restoredBuffer: AudioBuffer | undefined;
};

// Factory (and any already-decoded) samples keep their AudioBuffer in the
// cache under the sample id — there is no file to re-read and the factory root
// is handle-less, so the SampleLibrary file resolver would have nothing to
// resolve. A cold gesture uses only the exact buffer its restoration returned;
// another same-ID cache entry is not that gesture's audio and is left alone.
async function prepareSample(
    sample: LibrarySamplePayload,
    authority: Authority,
    assetTransfer: AssetTransfer,
    readTempo: () => number,
    hold: AudioHold,
    restoration: SampleRestoration
): Promise<Preparation> {
    const candidateBufferId = sample.audioBufferId ?? sample.id;
    let cachedBuffer = getCachedAudioBuffer({ bufferId: candidateBufferId });
    if (restoration.initiallyUncached) {
        if (restoration.restoredBuffer) {
            cachedBuffer = restoration.restoredBuffer;
        } else if (cachedBuffer) {
            notifyIfCurrent(authority, `Could not place "${sample.name}" — its audio changed before placement.`);
            return ABANDONED;
        }
    }
    if (!cachedBuffer) {
        let rejectedFactoryCache = false;
        const factoryBufferOptions: Parameters<typeof ensureFactorySampleBuffer>[0] = {
            sampleId: candidateBufferId,
        };
        if (restoration.initiallyUncached) {
            factoryBufferOptions.shouldAdoptCachedBuffer = () => {
                rejectedFactoryCache = true;
                return false;
            };
        }
        const factoryBuffer = await ensureFactorySampleBuffer(factoryBufferOptions);
        if (rejectedFactoryCache) {
            notifyIfCurrent(authority, `Could not place "${sample.name}" — its audio changed before placement.`);
            return ABANDONED;
        }
        if (factoryBuffer.status === 'unavailable') {
            notifyIfCurrent(authority, `Could not access "${sample.name}" — audio buffer is not available.`);
            return ABANDONED;
        }
        if (factoryBuffer.status === 'resolved') {
            cachedBuffer = factoryBuffer.buffer;
        }
    }
    if (!authority.isCurrent()) {
        return ABANDONED;
    }
    if (cachedBuffer) {
        return prepareCachedSample(sample, candidateBufferId, cachedBuffer, authority, readTempo);
    }
    return prepareLibraryFileSample(sample, authority, assetTransfer, readTempo, hold);
}

function buildPlacementActions(
    { sample, placement }: Pick<PlaceLibrarySampleInput, 'sample' | 'placement'>,
    prepared: PreparedSample,
    targetPlan: AudioTargetPlan,
    clipSourceTime: NonNullable<ReturnType<typeof planLibraryPlacementTiming>>['clipSourceTime']
): CreationBatchAction[] {
    const actions: CreationBatchAction[] = [];
    if (targetPlan.newTrack) {
        actions.push(compileNewAudioTrackAction(targetPlan.newTrack));
    }
    actions.push({
        type: 'addClip',
        payload: {
            trackId: targetPlan.trackId,
            startBeat: placement.startBeat,
            endBeat: placement.startBeat + prepared.durationBeats,
            name: sample.name,
            type: 'audio',
            audioBufferId: prepared.audioBufferId,
            assetHash: prepared.assetHash,
            ...clipSourceTime,
        },
    });
    return actions;
}

async function promoteCommittedSample(
    prepared: PreparedSample,
    batchResult: Awaited<ReturnType<typeof executeAppActionBatch>> | null,
    authority: Authority,
    assetTransfer: AssetTransfer
): Promise<void> {
    if (!prepared.assetLeaseId) {
        return;
    }
    let promoted: boolean;
    if (prepared.promoteAsset) {
        promoted = prepared.promoteAsset();
    } else {
        promoted = assetTransfer?.promoteStagedAsset(prepared.assetLeaseId) === true;
    }
    const fullyCommitted = batchResult?.status === 'committed' || batchResult?.status === 'committed-with-warning';
    if (promoted && prepared.rememberRawFileBinding && fullyCommitted && authority.isCurrent()) {
        await prepared.rememberRawFileBinding().catch(() => false);
    }
}

function confirmPreparedSampleSource(prepared: PreparedSample, authority: Authority, name: string): boolean {
    if (!authority.isCurrent()) {
        return false;
    }
    if (getCachedAudioBuffer({ bufferId: prepared.audioBufferId }) === prepared.audioBuffer) {
        return true;
    }
    notifyUser(`Could not place "${name}" — its audio changed before placement.`, 'error');
    return false;
}

async function commitPreparedPlacement(
    input: PlaceLibrarySampleInput,
    prepared: PreparedSample
): Promise<Awaited<ReturnType<typeof executeAppActionBatch>> | null> {
    const { sample, placement, authority, origin } = input;
    if (!confirmPreparedSampleSource(prepared, authority, sample.name)) {
        return null;
    }
    const timingPlan = planLibraryPlacementTiming(sample.timing, placement.startBeat, prepared.durationBeats);
    if (timingPlan === null) {
        notifyIfCurrent(
            authority,
            'Sync placement needs a steady tempo across the loop. Choose another spot or turn off Sync.'
        );
        return null;
    }
    const targetPlan = resolveAudioTarget(placement, sample.name);
    if (!targetPlan) {
        return null;
    }
    let assetRefusalReported = false;
    const canCommit = () => {
        if (!authority.isCurrent()) {
            return false;
        }
        const refusal = prepared.getAssetRefusal?.();
        if (refusal) {
            if (!assetRefusalReported) {
                notifyIfCurrent(authority, refusal);
                assetRefusalReported = true;
            }
            return false;
        }
        if (!confirmPreparedSampleSource(prepared, authority, sample.name)) {
            return false;
        }
        if (!timingPlan.isCurrent()) {
            notifyIfCurrent(
                authority,
                'The project tempo changed before placement. Drop the loop again to use the current tempo.'
            );
            return false;
        }
        return true;
    };
    const naming = BATCH_NAMING[origin];
    const actions = buildPlacementActions(input, prepared, targetPlan, timingPlan.clipSourceTime);
    return executeAppActionBatch(actions, {
        groupId: `${naming.groupIdPrefix}-${crypto.randomUUID()}`,
        groupLabel: `${naming.groupLabelPrefix}: ${sample.name}`,
        source: 'manual',
        requireCompensation: true,
        shouldExecute: canCommit,
    }).catch(() => null);
}

/**
 * Places a browser sample as one audio clip in one batch of registered
 * actions (one undo step, #4618). The sample is prepared first — cached or
 * factory buffer, else the library file decoded — and staged for sharing; any
 * failure there explains itself and leaves the project untouched. A staged
 * asset is promoted once on commit and released on every other path.
 */
function notifyPreparedWarning(prepared: PreparedSample, authority: Authority): void {
    if (!authority.isCurrent()) {
        return;
    }
    if (prepared.assetWarning) {
        notifyUser(prepared.assetWarning, 'warning');
    }
}

export async function placeLibrarySample(input: PlaceLibrarySampleInput): Promise<void> {
    const { sample, authority, readTempo } = input;
    if (sample.timing?.mode === 'sync' && isDesktopRuntime()) {
        notifyIfCurrent(
            authority,
            'Sync placement is available in the browser. Turn off Sync to place the original audio here.'
        );
        return;
    }
    const assetTransfer = getAssetTransfer();
    let uncommittedSample: PreparedSample | null = null;
    let releaseAudio: (() => void) | undefined;
    const decodeHold = openCachedAudioBufferHold();
    try {
        const candidateBufferId = sample.audioBufferId ?? sample.id;
        let preparation: Preparation;
        if (isImportedSampleId(sample.id)) {
            preparation = await prepareImportedSample({
                sample,
                authority,
                assetTransfer,
                readTempo,
                hold: decodeHold,
            });
        } else {
            const restored = await restoreUnpinnedAudioBuffersFromIdb({
                bufferIds: [candidateBufferId],
                isCurrent: authority.isCurrent,
            });
            releaseAudio = restored.release;
            if (!authority.isCurrent()) {
                return;
            }
            preparation = await prepareSample(sample, authority, assetTransfer, readTempo, decodeHold, {
                initiallyUncached: restored.initiallyUncachedIds.includes(candidateBufferId),
                restoredBuffer: restored.restoredBuffers.get(candidateBufferId),
            });
        }
        if (preparation.status === 'abandoned') {
            return;
        }
        const preparedSample = preparation.prepared;
        uncommittedSample = preparedSample;
        notifyPreparedWarning(preparedSample, authority);
        const batchResult = await commitPreparedPlacement(input, preparedSample);
        if (!retainedCreation(batchResult)) {
            releasePrepared(preparedSample, assetTransfer);
            return;
        }
        uncommittedSample = null;
        await promoteCommittedSample(preparedSample, batchResult, authority, assetTransfer);
    } catch {
        if (uncommittedSample) {
            releasePrepared(uncommittedSample, assetTransfer);
        }
        notifyIfCurrent(authority, LIBRARY_SAMPLE_MALFORMED_MESSAGE);
    } finally {
        decodeHold.release();
        releaseAudio?.();
    }
}
