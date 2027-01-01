import { type Clip } from '../../models/Track';
import { stripCutEdgeMicroFades } from '../clipEditing/stripCutEdgeMicroFades';

import { deletedRightContentEntry } from './deletedRightContentEntry';

/** Expected right-side clip left after deleting `range` of length `duration` ahead of it. */
export function deletedRightSurvivorClip(
    clip: Clip,
    id: string,
    range: { startBeat: number; endBeat: number },
    duration: number
): Clip {
    return stripCutEdgeMicroFades(
        {
            ...clip,
            id,
            startBeat: range.startBeat,
            endBeat: clip.endBeat - duration,
            audioOffsetBeats: (clip.audioOffsetBeats ?? 0) + (range.endBeat - clip.startBeat),
            ...deletedRightContentEntry(clip, range),
        },
        { start: true, end: false }
    );
}
