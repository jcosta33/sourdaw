import { type ProjectContext } from '../../../models/ProjectContext';
import { KIND_OBJECT } from '../protectionObjectForms';

/**
 * Whether a track kind noun says what a track is: "track" and "channel" any track, "bus" and "return" a
 * bus, "group" and "vca" a VCA track.
 */
export function kindNounFitsTrack(kindNoun: string, track: ProjectContext['tracks'][number]): boolean {
    const kind = KIND_OBJECT[kindNoun];
    if (kind === 'track') {
        return true;
    }
    if (kind === 'bus') {
        return track.kind === 'bus';
    }
    return kind === 'group' && track.kind === 'vca';
}
