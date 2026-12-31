import { useStore } from '#/infra/store/useStore';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import {
    defaultTransportState,
    readConstantTempoInRange,
    readTempoAtBeat,
    tempoMapStore,
    type TempoMapStoreState,
    transportStore,
} from '#/modules/Transport/stores';

import { type KeyParts } from '../../../models/LibraryTypes';
import { readSampleSongFit, readSongKey, type SongFitReader } from '../../../models/SampleSongFit';

const SONG_START_BEAT = 0;
const WHOLE_SONG = { fromBeat: SONG_START_BEAT, toBeat: Number.MAX_SAFE_INTEGER };
const EMPTY_TEMPO_MAP: TempoMapStoreState = { changes: [] };

/** The project key and the tempo at the start of the song, kept current as either changes. */
export function useSongSetting(): { songTempo: number; songKey: KeyParts | undefined } {
    const project = useStore(projectStore, defaultProjectStoreState);
    const tempoMap = useStore(tempoMapStore, EMPTY_TEMPO_MAP);
    const transport = useStore(transportStore, defaultTransportState);

    const songKey = readSongKey(project);
    // The clock is passed in so the tempo is recomputed when the subscribed values change.
    const songTempo = readTempoAtBeat({
        beat: SONG_START_BEAT,
        clock: { changes: tempoMap.changes, tempo: transport.tempo },
    });
    return { songTempo, songKey };
}

/** Whether one tempo holds over the whole song, kept current as the tempo map or the transport changes. */
export function useHasOneTempo(): boolean {
    // Transport reads its own stores, so no value here would tell the compiler that the answer has changed.
    'use no memo';
    useStore(tempoMapStore, EMPTY_TEMPO_MAP);
    useStore(transportStore, defaultTransportState);

    return readConstantTempoInRange(WHOLE_SONG) !== null;
}

/** A reader that compares one sample's analysis with the song. */
export function useSongFitReader(): SongFitReader {
    const { songTempo, songKey } = useSongSetting();
    return (analysis) => readSampleSongFit({ analysis, songTempo, songKey });
}
