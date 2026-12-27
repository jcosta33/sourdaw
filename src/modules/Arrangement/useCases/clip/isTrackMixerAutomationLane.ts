import { type ClipAutomationLaneSnapshot } from '../../events/arrangementClipStateSnapshots';

/**
 * Single rule for track-level mixer automation lanes (`gain` and `pan` with no
 * `clipId`). Device-parameter, clip-scoped, and foreign-track lanes are excluded.
 */
export function isTrackMixerAutomationLane(
    lane: Pick<ClipAutomationLaneSnapshot, 'trackId' | 'clipId' | 'parameterId'>,
    trackId: string
): boolean {
    return lane.trackId === trackId && !lane.clipId && (lane.parameterId === 'gain' || lane.parameterId === 'pan');
}
