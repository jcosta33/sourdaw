import { type ProjectContext } from '../../models/ProjectContext';

/** Human-readable track name from the project snapshot, disambiguated by track number when duplicate names exist. */
export function formatContextTrackName(trackId: string, context: ProjectContext): string | null {
    const index = context.tracks.findIndex((track) => track.id === trackId);
    if (index < 0) {
        return null;
    }
    const track = context.tracks[index];
    if (!track) {
        return null;
    }
    const sameNameCount = context.tracks.filter((candidate) => candidate.name === track.name).length;
    if (sameNameCount > 1) {
        return `${track.name} (track ${String(index + 1)})`;
    }
    return track.name;
}
