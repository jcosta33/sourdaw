import { type ReactElement } from 'react';

import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { type Clip, trackStore, type TrackStoreState } from '#/modules/Arrangement/stores';
import { SongPlayhead } from '#/modules/Transport/presentations/views';
import { resolveClipBeatOrigin } from '#/utils/clipLoopOrigin';

import { beatToPianoRollX } from '../../../helpers/audibleNoteWindow';
import { readClipBeatAtSongBeat } from '../../../helpers/clipPlayheadBeat';

type PianoRollPlayheadProps = {
    clipId: string;
    beatWidth: number;
};

function selectClip(state: TrackStoreState | null, clipId: string): Clip | undefined {
    return state?.tracks.flatMap((track) => track.clips).find((clip) => clip.id === clipId);
}

// Takes the clip itself, so that a moved or trimmed clip makes a new mapping and repaints while stopped.
function resolvePlayheadX(clip: Clip | undefined, beatWidth: number, songBeat: number): number | null {
    if (!clip) {
        return null;
    }
    const originBeat = resolveClipBeatOrigin(clip);
    const clipBeat = readClipBeatAtSongBeat(clip.id, songBeat);
    if (clipBeat === undefined || clipBeat < originBeat) {
        return null;
    }
    return beatToPianoRollX(clipBeat, beatWidth, originBeat);
}

export function PianoRollPlayhead({ clipId, beatWidth }: PianoRollPlayheadProps): ReactElement {
    const clip = useStoreSelector(trackStore, (state) => selectClip(state, clipId));

    return <SongPlayhead resolveX={(songBeat) => resolvePlayheadX(clip, beatWidth, songBeat)} />;
}
