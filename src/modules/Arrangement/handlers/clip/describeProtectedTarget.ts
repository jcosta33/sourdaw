import { type Clip, type Track } from '../../models/Track';
import { getHeldClips } from '../../models/TrackAlternativeClips';
import { timelineEditingStore } from '../../stores/timelineEditingStore';
import { filterTracksShownInViews } from '../../transformers/filterTracksShownInViews';

type ProtectedClip = Pick<Clip, 'id' | 'name'>;
type ProtectedTrack = Pick<
    Track,
    | 'id'
    | 'name'
    | 'kind'
    | 'parentId'
    | 'hidden'
    | 'clips'
    | 'activeAlternativeId'
    | 'alternatives'
    | 'showVariationLanes'
>;
type NamedTarget = Pick<Clip, 'id' | 'name'>;

function hasRepeatedName(target: NamedTarget, candidates: readonly NamedTarget[]): boolean {
    return candidates.some((candidate) => candidate.id !== target.id && candidate.name === target.name);
}

function formatName(target: NamedTarget, ambiguous: boolean): string {
    return `"${target.name}"${ambiguous ? ` (${target.id})` : ''}`;
}

function formatClipName(clip: ProtectedClip, owner: ProtectedTrack): string {
    const visibleClips = owner.showVariationLanes === true ? getHeldClips(owner) : owner.clips;
    return formatName(clip, hasRepeatedName(clip, visibleClips));
}

function formatTrackName(track: ProtectedTrack, tracks: readonly ProtectedTrack[]): string {
    const visibleTracks = filterTracksShownInViews(tracks, timelineEditingStore.value?.showHiddenTracks ?? false);
    return formatName(track, hasRepeatedName(track, visibleTracks));
}

/** A clip's visible name, qualified only when its owning track holds another clip of that name. */
export function describeProtectedClip(clip: ProtectedClip, owner: ProtectedTrack): string {
    return `clip ${formatClipName(clip, owner)}`;
}

/** A clip and owning track as the arrangement names them, with stable ids only for remaining ambiguity. */
export function describeProtectedClipLocation(
    clip: ProtectedClip,
    owner: ProtectedTrack,
    tracks: readonly ProtectedTrack[]
): string {
    return `Clip ${formatClipName(clip, owner)} on track ${formatTrackName(owner, tracks)}`;
}

/** A track's visible name, qualified by its stable id only when another track shares that name. */
export function describeProtectedTrack(track: ProtectedTrack, tracks: readonly ProtectedTrack[]): string {
    return `Track ${formatTrackName(track, tracks)}`;
}
