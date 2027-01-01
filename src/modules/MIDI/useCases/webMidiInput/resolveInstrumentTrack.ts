import { hasPadOutputHost } from '#/modules/AudioEngine/useCases';
import { resolveMidiOutputDestinationTrack } from '#/utils/midiOutputRouting';

import type { Track, TrackStoreState } from '#/modules/Arrangement/stores';

/**
 * Resolve the instrument-bearing track and child-pad route for a MIDI origin.
 *
 * Follows any `midiOutputTrackId` routing chain first (returning `null` on broken
 * or cyclic routes), then resolves a Toaster parent when the destination is a
 * Toaster child track. This Arrangement-aware decision belongs to the use-case
 * composition layer; repositories receive the resolved instrument port only.
 */
export function resolveInstrumentTrack(
    trackState: TrackStoreState | null,
    trackId: string
): { instrumentTrack: Track; toasterChildPad: number | null } | null {
    if (!trackId || !trackState) {
        return null;
    }
    const targetTrack = trackState.tracks.find((track) => track.id === trackId);
    if (!targetTrack) {
        return null;
    }
    const routedTrack = resolveMidiOutputDestinationTrack(trackState.tracks, targetTrack);
    if (!routedTrack) {
        return null;
    }
    if (routedTrack.parentId) {
        const parent = trackState.tracks.find((track) => track.id === routedTrack.parentId);
        if (parent && hasPadOutputHost(parent.devices)) {
            const toasterChildren = trackState.tracks.filter((track) => track.parentId === routedTrack.parentId);
            return {
                instrumentTrack: parent,
                toasterChildPad: toasterChildren.findIndex((track) => track.id === routedTrack.id),
            };
        }
    }
    return {
        instrumentTrack: routedTrack,
        toasterChildPad: null,
    };
}
