import { logger } from '#/infra/logger/appLogger';
import { trackStore } from '#/modules/Arrangement/stores';
import {
    cacheAudioBuffer,
    decodePcm16Wav,
    getAudioContext,
    getCachedAudioBuffer,
} from '#/modules/AudioEngine/useCases';

import { clearCollaborationFailure } from './clearCollaborationFailure';
import { type InstalledSessionOwner, type SessionOwnerLiveness } from './sessionContracts';

// -- Asset resolution --

type AssetClipAlias = {
    trackId: string;
    clipId: string;
    hash: string;
    bufferId: string;
};

function assetClipAliasKey(alias: AssetClipAlias): string {
    return JSON.stringify([alias.trackId, alias.clipId, alias.hash, alias.bufferId]);
}

function collectActiveAssetAliases(state: typeof trackStore.value, hash?: string): AssetClipAlias[] {
    const aliases: AssetClipAlias[] = [];
    for (const track of state?.tracks ?? []) {
        for (const clip of track.clips) {
            if (!clip.assetHash || !clip.audioBufferId || (hash !== undefined && clip.assetHash !== hash)) {
                continue;
            }
            aliases.push({ trackId: track.id, clipId: clip.id, hash: clip.assetHash, bufferId: clip.audioBufferId });
        }
    }
    return aliases;
}

function observeActiveAssetAliases(owner: InstalledSessionOwner, liveness: SessionOwnerLiveness): () => void {
    let previousAliases = new Set<string>();
    function scan(state: typeof trackStore.value): void {
        if (!liveness.canWrite(owner)) {
            return;
        }
        const nextAliases = new Set<string>();
        const newlyActiveByHash = new Map<string, AssetClipAlias[]>();
        for (const alias of collectActiveAssetAliases(state)) {
            const key = assetClipAliasKey(alias);
            nextAliases.add(key);
            if (previousAliases.has(key) || owner.resolvingAssetAliasKeys.has(key)) {
                continue;
            }
            if (getCachedAudioBuffer({ bufferId: alias.bufferId })) {
                continue;
            }
            const grouped = newlyActiveByHash.get(alias.hash) ?? [];
            grouped.push(alias);
            newlyActiveByHash.set(alias.hash, grouped);
        }
        previousAliases = nextAliases;
        for (const [hash, aliases] of newlyActiveByHash) {
            if (owner.assetTransfer?.getAsset(hash)) {
                void resolveAssetForClips(owner, hash, liveness, aliases);
            }
        }
    }
    const unsubscribe = trackStore.subscribe(scan);
    try {
        scan(trackStore.value);
    } catch (error) {
        unsubscribe();
        throw error;
    }
    return unsubscribe;
}

function isCurrentUncachedAssetClip(trackId: string, clipId: string, hash: string, bufferId: string): boolean {
    const currentTrack = trackStore.value?.tracks.find((track) => track.id === trackId);
    const currentClip = currentTrack?.clips.find((clip) => clip.id === clipId);
    return (
        currentClip?.assetHash === hash && currentClip.audioBufferId === bufferId && !getCachedAudioBuffer({ bufferId })
    );
}

function decodePeerAsset(
    bytes: ArrayBuffer,
    context: BaseAudioContext,
    owner: InstalledSessionOwner,
    liveness: SessionOwnerLiveness
): Promise<AudioBuffer> {
    return (
        decodePcm16Wav(bytes, context, {
            shouldContinue: () => liveness.canWrite(owner),
        }) ?? context.decodeAudioData(bytes)
    );
}

/**
 * A delivered asset resolves current clips that reference its hash; a new clip
 * can also reuse raw bytes already resident in this session. Both paths decode
 * into the AudioEngine cache so the scheduler can play the clip. Only delivery
 * completes a transfer and clears its failure, not passive reuse of older bytes.
 */
type AssetClipResolutionContext = {
    owner: InstalledSessionOwner;
    hash: string;
    blob: Blob;
    ctx: BaseAudioContext;
    liveness: SessionOwnerLiveness;
};

async function resolveAssetAlias(
    alias: AssetClipAlias,
    resolution: AssetClipResolutionContext
): Promise<'continue' | 'stop'> {
    const { owner, hash, blob, ctx, liveness } = resolution;
    const key = assetClipAliasKey(alias);
    if (
        owner.resolvingAssetAliasKeys.has(key) ||
        !isCurrentUncachedAssetClip(alias.trackId, alias.clipId, hash, alias.bufferId)
    ) {
        return 'continue';
    }
    owner.resolvingAssetAliasKeys.add(key);
    const { trackId, clipId, bufferId } = alias;
    try {
        const arrayBuffer = await blob.arrayBuffer();
        if (!liveness.canWrite(owner)) {
            return 'stop';
        }
        if (!isCurrentUncachedAssetClip(trackId, clipId, hash, bufferId)) {
            return 'continue';
        }
        const audioBuffer = await decodePeerAsset(arrayBuffer, ctx, owner, liveness);
        if (!liveness.canWrite(owner)) {
            return 'stop';
        }
        if (!isCurrentUncachedAssetClip(trackId, clipId, hash, bufferId)) {
            return 'continue';
        }
        cacheAudioBuffer({ bufferId, buffer: audioBuffer });
    } catch {
        if (liveness.canWrite(owner)) {
            logger.warn('[Collaboration] Failed to decode asset for clip', clipId);
        }
    } finally {
        owner.resolvingAssetAliasKeys.delete(key);
    }
    return 'continue';
}

async function resolveAssetForClips(
    owner: InstalledSessionOwner,
    hash: string,
    liveness: SessionOwnerLiveness,
    newlyActiveAliases?: readonly AssetClipAlias[]
): Promise<void> {
    if (!liveness.canWrite(owner)) {
        return;
    }
    const blob = owner.assetTransfer?.getAsset(hash);
    if (!blob) {
        return;
    }

    const aliases = newlyActiveAliases ?? collectActiveAssetAliases(trackStore.value, hash);
    let ctx: BaseAudioContext;
    try {
        ctx = getAudioContext();
    } catch (error) {
        logger.warn('[Collaboration] Audio context unavailable for asset decode', error);
        return;
    }

    const resolution: AssetClipResolutionContext = { owner, hash, blob, ctx, liveness };
    for (const alias of aliases) {
        if ((await resolveAssetAlias(alias, resolution)) === 'stop') {
            return;
        }
    }

    // A delivered asset retires whatever transfer failure is on the panel. The
    // failure row is written by `onTransferFailed` and otherwise only cleared by
    // session-lifecycle use cases, so without this the message survives its own
    // successful retry and sits there until the user leaves the session.
    if (newlyActiveAliases === undefined && liveness.canWrite(owner)) {
        clearCollaborationFailure();
    }
}

/** Peer audio asset decoding into the AudioEngine cache and the clip alias observer. */
export const sessionAssetResolution = {
    observeActiveAssetAliases,
    resolveAssetForClips,
    isCurrentUncachedAssetClip,
    decodePeerAsset,
    collectActiveAssetAliases,
};
