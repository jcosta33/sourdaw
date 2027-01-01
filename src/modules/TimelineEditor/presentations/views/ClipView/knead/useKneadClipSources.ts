import { useStore } from '#/infra/store/useStore';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { warpStateStore } from '#/modules/Arrangement/stores';
import { kneadStore } from '#/modules/Knead/stores';
import { hostsKnead } from '#/modules/Knead/useCases';
import { projectStore } from '#/modules/Project/stores';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';

import { useTracks } from '../../../hooks/useTracks';
import { resolveClipWindow } from '../kneadWindowGeometry';
import { useCachedBuffer } from '../waveform/useWaveformSource';

import { type KneadBeatAxisSource } from './kneadBeatAxis';

const defaultTempoMapState = { changes: [] };
const DEFAULT_NOTE_COLOR = '#5a9673';

const noteColorOf = (clipColor: string | undefined, trackColor: string | undefined): string =>
    clipColor || trackColor || DEFAULT_NOTE_COLOR;

/** Everything the Knead editor reads about its clip. */
export const useKneadClipSources = (trackId: string, clipId: string) => {
    const { tracks } = useTracks();
    const track = tracks.find((time) => time.id === trackId);
    const kneadStoreState = useStore(kneadStore, {
        activeClipId: null,
        clips: {},
        contours: {},
        isAnalyzing: false,
        analysisProgress: 0,
    });
    const transportState = useStore(transportStore, defaultTransportState);
    const tempoMapState = useStore(tempoMapStore, defaultTempoMapState);
    const { keyRoot, scaleName } = useStore(projectStore);
    const warpState = useStoreSelector(warpStateStore, (state) => state?.states[clipId]);
    const tempoChanges = tempoMapState.changes;
    // Stored blob times are source time. The editable window is the source
    // entry offset at the clip-start tempo and the clip's span integrated over
    // the tempo map; every Knead x coordinate is mapped relative to it.
    const clipWindow = resolveClipWindow(track, clipId, tempoChanges, transportState.tempo);
    const clip = track?.clips.find((candidate) => candidate.id === clipId);
    const buffer = useCachedBuffer(clip?.audioBufferId ?? '');
    const beatSource: KneadBeatAxisSource = {
        clip,
        warpState,
        sourceDurationSeconds: buffer?.duration ?? clipWindow.windowEndSeconds,
        clock: { tempo: transportState.tempo, changes: tempoChanges },
    };

    return {
        clip,
        hasKnead: hostsKnead(track?.devices ?? []),
        kneadState: kneadStoreState.clips[clipId],
        contour: kneadStoreState.contours[clipId],
        analysisProgress: kneadStoreState.analysisProgress,
        color: noteColorOf(clip?.color, track?.color),
        keyRoot,
        scaleName,
        window: { startSeconds: clipWindow.windowStartSeconds, endSeconds: clipWindow.windowEndSeconds },
        beatSource,
    };
};
