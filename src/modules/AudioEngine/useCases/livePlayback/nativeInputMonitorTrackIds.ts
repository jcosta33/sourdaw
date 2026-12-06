import { type AudioGraphCommand } from '../../models/AudioGraphBackend';

export function nativeInputMonitorTrackIds(commands: readonly AudioGraphCommand[]): readonly string[] {
    return commands.flatMap((command) =>
        command.kind === 'set-track-input-monitoring' && command.enabled ? [command.trackId] : []
    );
}
