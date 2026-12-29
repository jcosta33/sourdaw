import { clipAudioAssetStagerRef, type ClipAudioAssetStager } from './clipAudioAssetStagingState';

/**
 * Register the stager that turns a cached `AudioBuffer` into a shareable,
 * hash-verified asset.
 *
 * The seam exists because the encoder lives in the audio-rendering layer and
 * importing its barrel from Arrangement is a module cycle — that layer's own
 * render pipeline imports Arrangement's use cases. The composition root wires the
 * real implementation; until then, a staged identity is simply unavailable
 * and clips carry no `assetHash`.
 */
export function setClipAudioAssetStager(next: ClipAudioAssetStager): void {
    clipAudioAssetStagerRef.current = next;
}
