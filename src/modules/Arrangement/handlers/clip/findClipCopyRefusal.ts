import { resolveEligibleClipWriteTarget } from '../../stores/resolveEligibleClipWriteTarget';

type ClipCopyRequest = {
    clipId: string;
    /** The track the copy lands on; the source's own track when absent. */
    destinationTrackId?: string;
    /** The id the copy will take; not yet drawn when absent. */
    targetClipId: string | undefined;
};

/** Why a copy of the clip cannot be made as requested, or null when it can. */
export function findClipCopyRefusal({ clipId, destinationTrackId, targetClipId }: ClipCopyRequest): string | null {
    const source = resolveEligibleClipWriteTarget({ clipId });
    if (source.status === 'missing') {
        return `Clip "${clipId}" is not in the project`;
    }
    if (source.status !== 'eligible' || !('clipId' in source)) {
        return `Clip "${clipId}" cannot be copied`;
    }
    const trackId = destinationTrackId ?? source.trackId;
    const destination = resolveEligibleClipWriteTarget({ trackId });
    if (destination.status === 'missing') {
        return `Track "${trackId}" is not in the project`;
    }
    if (destination.status !== 'eligible') {
        return `Track "${trackId}" cannot hold clips`;
    }
    if (targetClipId === undefined) {
        return null;
    }
    if (targetClipId.length === 0) {
        return 'The copy has no clip id';
    }
    return resolveEligibleClipWriteTarget({ clipId: targetClipId }).status === 'missing'
        ? null
        : `Clip "${targetClipId}" already exists`;
}
