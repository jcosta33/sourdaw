import { type AudioGraphCommand } from '../../models/AudioGraphBackend';

export function installedClipCounts(commands: readonly AudioGraphCommand[]): ReadonlyMap<string, number> {
    const counts = new Map<string, number>();
    for (const command of commands) {
        if (command.kind === 'schedule-clip') {
            const id = command.playback.trackId;
            counts.set(id, (counts.get(id) ?? 0) + 1);
        }
    }
    return counts;
}
