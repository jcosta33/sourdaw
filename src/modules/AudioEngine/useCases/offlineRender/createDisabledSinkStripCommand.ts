import { type Track } from '#/modules/Arrangement/stores';

import { type AudioGraphCommand } from '../../models/AudioGraphBackend';

/**
 * Build a silent, device-free strip command for a disabled output sink.
 * Both `muted` and `soloGated` are forced true so nothing routed into it
 * can reach the mix.
 */
export function createDisabledSinkStripCommand(track: Track): AudioGraphCommand {
    const shared = {
        name: track.name,
        devices: [],
        state: {
            gain: 0,
            pan: 0,
            muted: true,
            soloGated: true,
            vcaMultiplier: 1,
        },
        honorMuted: true,
        contributesAudio: false,
    } as const;

    if (track.kind === 'bus') {
        return { kind: 'create-bus-strip', busId: track.id, ...shared };
    }
    return { kind: 'create-track-strip', trackId: track.id, ...shared };
}
