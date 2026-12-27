import { type Clip, type Track } from '../../models/Track';
import { getHeldClips } from '../../models/TrackAlternativeClips';
import { timelineEditingStore } from '../../stores/timelineEditingStore';
import { getVisibleTimelineTracks } from '../../transformers/getVisibleTimelineTracks';

type ProtectedClip = Pick<Clip, 'id' | 'name'>;
type ProtectedTrack = Pick<
    Track,
    | 'id'
    | 'name'
    | 'kind'
    | 'parentId'
    | 'hidden'
    | 'collapsed'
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

function getVisibleTracks(tracks: readonly ProtectedTrack[]): ProtectedTrack[] {
    return getVisibleTimelineTracks(tracks, timelineEditingStore.value?.showHiddenTracks ?? false);
}

function formatClipName(clip: ProtectedClip, owner: ProtectedTrack, visibleTracks: readonly ProtectedTrack[]): string {
    const ownerIsVisible = visibleTracks.some((track) => track.id === owner.id);
    const visibleClips = owner.showVariationLanes === true && ownerIsVisible ? getHeldClips(owner) : owner.clips;
    return formatName(clip, hasRepeatedName(clip, visibleClips));
}

function formatTrackName(track: ProtectedTrack, visibleTracks: readonly ProtectedTrack[]): string {
    return formatName(track, hasRepeatedName(track, visibleTracks));
}

/** A clip's visible name, qualified only when its owning track holds another clip of that name. */
export function describeProtectedClip(
    clip: ProtectedClip,
    owner: ProtectedTrack,
    tracks: readonly ProtectedTrack[]
): string {
    return `clip ${formatClipName(clip, owner, getVisibleTracks(tracks))}`;
}

/** A clip and owning track as the arrangement names them, with stable ids only for remaining ambiguity. */
export function describeProtectedClipLocation(
    clip: ProtectedClip,
    owner: ProtectedTrack,
    tracks: readonly ProtectedTrack[]
): string {
    const visibleTracks = getVisibleTracks(tracks);
    return `Clip ${formatClipName(clip, owner, visibleTracks)} on track ${formatTrackName(owner, visibleTracks)}`;
}

/** A track's visible name, qualified by its stable id only when another track shares that name. */
export function describeProtectedTrack(track: ProtectedTrack, tracks: readonly ProtectedTrack[]): string {
    return `Track ${formatTrackName(track, getVisibleTracks(tracks))}`;
}
