import { getStoredWarpState } from '#/modules/Arrangement/stores';

import { elasticAudioStore, defaultElasticAudioState } from '../../stores/elasticAudio';

export function openElasticEditor(clipId: string): void {
    const current = elasticAudioStore.value ?? defaultElasticAudioState;
    const markers = getStoredWarpState(clipId)?.markers ?? [];
    elasticAudioStore.set({
        ...current,
        openClipId: clipId,
        selectedMarkerIds: [],
        detected: markers.some((marker) => marker.origin === 'transient-auto'),
    });
}
