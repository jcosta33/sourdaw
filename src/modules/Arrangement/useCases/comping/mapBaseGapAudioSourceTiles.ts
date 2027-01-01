import { type AudioSourceTile } from '#/utils/audioSourceTime';

import { type TakeReKeyClipWindow } from './takeReKeyTransition';

/** Move base-gap tiles onto the surviving fragments a re-key produces. */
export function mapBaseGapAudioSourceTiles(
    tiles: readonly AudioSourceTile[],
    windows: readonly TakeReKeyClipWindow[],
    transformed: ReadonlySet<string>
): AudioSourceTile[] {
    const mapped: AudioSourceTile[] = [];
    for (const tile of tiles) {
        if (!transformed.has(tile.clipId)) {
            mapped.push(tile);
            continue;
        }
        for (const window of windows) {
            if (window.sourceClipId !== tile.clipId) {
                continue;
            }
            const start = Math.max(tile.startBeat, window.sourceStartBeat);
            const end = Math.min(tile.endBeat, window.sourceEndBeat);
            if (start >= end) {
                continue;
            }
            const delta = window.targetStartBeat - window.sourceStartBeat;
            mapped.push({
                clipId: window.targetClipId,
                startBeat: start + delta,
                endBeat: end + delta,
                audioSource: {
                    ...tile.audioSource,
                    startBeat: tile.audioSource.startBeat + delta,
                    loopOriginBeat: tile.audioSource.loopOriginBeat + delta,
                    audioLoopPassOriginBeat: tile.audioSource.audioLoopPassOriginBeat + delta,
                },
            });
        }
    }
    mapped.sort((a, b) => a.clipId.localeCompare(b.clipId) || a.startBeat - b.startBeat);
    return mapped;
}
