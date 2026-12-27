import { type Track } from '#/modules/Arrangement/stores';

import { type AudioGraphCreateVcaTrackCommand } from '../../models/AudioGraphBackend';

/**
 * Emit `create-vca-track` commands for every active canonical VCA track,
 * applying the empty-VCA-solo guard (`soloed: vca.soloed && hasAssignedStrip`)
 * so Rust `daw-engine` matches Sourdaw's law that an empty soloed VCA leaves
 * the mix audible.
 */
export function buildActiveVcaTrackCommands(
    projectTracks: readonly Track[],
    stripTracks: readonly Track[]
): AudioGraphCreateVcaTrackCommand[] {
    const assignedVcaIds = new Set<string>();
    for (const strip of stripTracks) {
        if (strip.vcaGroupId) {
            assignedVcaIds.add(strip.vcaGroupId);
        }
    }

    const commands: AudioGraphCreateVcaTrackCommand[] = [];
    for (const track of projectTracks) {
        if (track.kind !== 'vca' || track.disabled) {
            continue;
        }
        commands.push({
            kind: 'create-vca-track',
            vcaId: track.id,
            name: track.name,
            gain: Number.isFinite(track.gain) && track.gain >= 0 ? track.gain : 1,
            muted: track.muted,
            soloed: track.soloed && assignedVcaIds.has(track.id),
        });
    }
    return commands;
}
