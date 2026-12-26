/** The shape of the song on the compact overview: along it, how many tracks hold a clip. */

type ShapeTrack = { clips: readonly { startBeat: number; endBeat: number }[] };

/** The number of busy tracks from this beat until the next step's. */
export type BusyTrackStep = { beat: number; count: number };

type ClipEdge = { beat: number; trackIndex: number; delta: 1 | -1 };

/** One sorted sweep over the clip edges. */
export function getBusyTrackSteps(tracks: readonly ShapeTrack[]): BusyTrackStep[] {
    const edges: ClipEdge[] = [];
    for (const [trackIndex, track] of tracks.entries()) {
        for (const clip of track.clips) {
            if (clip.endBeat > clip.startBeat) {
                edges.push({ beat: clip.startBeat, trackIndex, delta: 1 });
                edges.push({ beat: clip.endBeat, trackIndex, delta: -1 });
            }
        }
    }

    const sorted = edges.toSorted((first, second) => first.beat - second.beat);
    const openClips = new Map<number, number>();
    const steps: BusyTrackStep[] = [];
    let busyTracks = 0;

    for (const [index, edge] of sorted.entries()) {
        const before = openClips.get(edge.trackIndex) ?? 0;
        const after = before + edge.delta;
        openClips.set(edge.trackIndex, after);
        if (before === 0 && after > 0) {
            busyTracks += 1;
        }
        if (before > 0 && after === 0) {
            busyTracks -= 1;
        }

        // Every edge on one beat is taken before the step is read.
        if (sorted[index + 1]?.beat !== edge.beat) {
            steps.push({ beat: edge.beat, count: busyTracks });
        }
    }

    return steps;
}
