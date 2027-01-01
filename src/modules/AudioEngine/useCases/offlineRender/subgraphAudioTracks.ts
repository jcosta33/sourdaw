import { type Track } from '#/modules/Arrangement/stores';

/**
 * The tracks whose audio strips a subgraph builds: everything except MIDI-only
 * sources, which are present only to feed their routed notes. The target always
 * builds, even if a caller mistakenly marks it MIDI-only.
 */
export function subgraphAudioTracks(
    renderTracks: readonly Track[],
    targetTrackId: string,
    midiOnlyTrackIds: readonly string[] | undefined
): readonly Track[] {
    const midiOnlyIds = new Set(midiOnlyTrackIds ?? []);
    return renderTracks.filter((track) => track.id === targetTrackId || !midiOnlyIds.has(track.id));
}
