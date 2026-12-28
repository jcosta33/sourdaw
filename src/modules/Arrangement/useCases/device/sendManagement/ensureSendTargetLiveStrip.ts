import { getTrackStrip, hostsPadOutputs } from '#/modules/AudioEngine/useCases';

import { getAllTracks } from '../../../repositories/track/getAllTracks';
import { shouldCreateLiveTrackStrip } from '../../../stores/trackEligibility';
import { type Track } from '../../../stores/trackStore';
import { projectTrackToLiveStrip } from '../../projectTrackToLiveStrip';

/**
 * Ensures an uninitialized send target bus (and any uninitialized upstream
 * output targets) has its live strip projected before a send wires into it.
 */
export function ensureSendTargetLiveStrip(sourceTrackId: string, busId: string): void {
    if (getTrackStrip(sourceTrackId) === undefined || getTrackStrip(busId) !== undefined) {
        return;
    }

    const tracksById = new Map<string, Track | null>();
    for (const track of getAllTracks()) {
        tracksById.set(track.id, tracksById.has(track.id) ? null : track);
    }

    const chainToInitialize: Track[] = [];
    const visited = new Set<string>();
    let cursor = tracksById.get(busId);
    while (cursor && !visited.has(cursor.id)) {
        if (!shouldCreateLiveTrackStrip(cursor, hostsPadOutputs) || getTrackStrip(cursor.id) !== undefined) {
            break;
        }
        visited.add(cursor.id);
        chainToInitialize.push(cursor);
        if (cursor.outputId === 'hw_out') {
            break;
        }
        cursor = tracksById.get(cursor.outputId);
    }

    for (let index = chainToInitialize.length - 1; index >= 0; index--) {
        const track = chainToInitialize[index];
        if (!track) {
            continue;
        }
        projectTrackToLiveStrip({
            trackId: track.id,
            deferSidechainWiring: index > 0,
            activateDormantExternalPlugins: true,
        });
    }
}
