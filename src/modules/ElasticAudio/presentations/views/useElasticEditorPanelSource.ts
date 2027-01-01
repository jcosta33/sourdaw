import { useStore } from '#/infra/store/useStore';
import {
    clipSelectionStore,
    defaultClipSelectionState,
    defaultTimelineEditingState,
    defaultTrackState,
    defaultWarpStateStoreState,
    timelineEditingStore,
    trackStore,
    warpStateStore,
} from '#/modules/Arrangement/stores';
import { preferencesStore } from '#/modules/Preferences/stores';
import { defaultPreferences } from '#/modules/Preferences/useCases';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';

import { audioWarpStore, type WarpAlgorithm } from '../../stores/audioWarp';
import { defaultElasticAudioState, elasticAudioStore } from '../../stores/elasticAudio';
import { resolveElasticEditorTarget } from '../../useCases/elasticAudio/resolveElasticEditorTarget';
import { useMarkerDragPreview } from '../hooks/useMarkerDragPreview';

import { DEFAULT_TEMPO_MAP_STATE, EMPTY_WARP_STATE } from './elasticEditorPanelModel';

export function useElasticEditorPanelSource() {
    const elasticState = useStore(elasticAudioStore, defaultElasticAudioState);
    const preferences = useStore(preferencesStore, defaultPreferences);
    const timelineEditing = useStore(timelineEditingStore, defaultTimelineEditingState);
    const clipSelection = useStore(clipSelectionStore, defaultClipSelectionState);
    const trackState = useStore(trackStore, defaultTrackState);
    const warpStates = useStore(warpStateStore, defaultWarpStateStoreState);
    const defaultAlgorithm: WarpAlgorithm = 'repitch';
    const warpSnapshot = useStore(audioWarpStore, {
        clipSettings: new Map(),
        defaultAlgorithm,
        globalPitchShift: 0,
    });

    const { clipId, trackName, clip } = resolveElasticEditorTarget(elasticState, clipSelection, trackState);
    const snapValue = timelineEditing.snapValue;
    const transientSensitivity = preferences.elasticTransientSensitivity;

    const tempo = useStore(transportStore, defaultTransportState).tempo;
    const tempoMapState = useStore(tempoMapStore, DEFAULT_TEMPO_MAP_STATE);
    const tempoMapChanges = tempoMapState.changes;
    const storedWarpState = (clipId === null ? undefined : warpStates.states[clipId]) ?? EMPTY_WARP_STATE;
    // A marker drag previews here and writes the document once, on release.
    const markerDrag = useMarkerDragPreview(clipId);
    const warpState = markerDrag.overlay(storedWarpState);

    return {
        elasticState,
        clipId,
        trackName,
        clip,
        snapValue,
        transientSensitivity,
        tempo,
        tempoMapChanges,
        storedWarpState,
        markerDrag,
        warpState,
        warpSnapshot,
    };
}

export type ElasticEditorPanelSource = ReturnType<typeof useElasticEditorPanelSource>;
