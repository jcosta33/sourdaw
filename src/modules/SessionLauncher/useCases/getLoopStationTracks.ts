import { type LoopSlot } from '../stores/loopStationStore';

type SlotContent = Pick<LoopSlot, 'trackId' | 'layers' | 'state'>;

// A recording in progress counts as a loop; an empty slot with no layers does not.
function holdsLoop(trackId: string, slots: readonly SlotContent[]): boolean {
    return slots.some((slot) => slot.trackId === trackId && (slot.layers.length > 0 || slot.state !== 'empty'));
}

/**
 * The tracks the Loop Station shows as columns and its pads address: the audio tracks, then any other
 * track that still holds a loop. Those come last so that their coming and going moves no audio column.
 */
export function getLoopStationTracks<TTrack extends { readonly id: string; readonly kind: string }>(
    tracks: readonly TTrack[],
    slots: readonly SlotContent[]
): TTrack[] {
    const audioTracks = tracks.filter((track) => track.kind === 'audio');
    const otherLoopTracks = tracks.filter((track) => track.kind !== 'audio' && holdsLoop(track.id, slots));
    return [...audioTracks, ...otherLoopTracks];
}
