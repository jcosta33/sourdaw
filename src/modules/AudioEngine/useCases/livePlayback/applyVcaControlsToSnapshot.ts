import { type AudioGraphCommand } from '../../models/AudioGraphBackend';

import { type LiveVcaValues } from './nativeLiveAutomationWriterState';

function applyVcaMutation(
    target: Map<string, LiveVcaValues>,
    command: Extract<AudioGraphCommand, { kind: 'set-vca-multiplier' | 'set-vca-mute' | 'set-vca-solo' }>
): void {
    const existing = target.get(command.vcaId);
    if (!existing) {
        return;
    }
    if (command.kind === 'set-vca-multiplier') {
        target.set(command.vcaId, { ...existing, gain: command.multiplier });
        return;
    }
    if (command.kind === 'set-vca-mute') {
        target.set(command.vcaId, { ...existing, muted: command.muted });
        return;
    }
    target.set(command.vcaId, { ...existing, soloed: command.soloed });
}

/** Fold an engine-accepted batch's VCA control commands onto the live engine VCA mirror. */
export function applyVcaControlsToSnapshot(
    target: Map<string, LiveVcaValues>,
    commands: readonly AudioGraphCommand[]
): void {
    for (const command of commands) {
        if (command.kind === 'create-vca-track') {
            target.set(command.vcaId, {
                name: command.name ?? '',
                gain: command.gain ?? 1,
                muted: command.muted ?? false,
                soloed: command.soloed ?? false,
            });
            continue;
        }
        if (command.kind === 'remove-vca-track') {
            target.delete(command.vcaId);
            continue;
        }
        if (
            command.kind === 'set-vca-multiplier' ||
            command.kind === 'set-vca-mute' ||
            command.kind === 'set-vca-solo'
        ) {
            applyVcaMutation(target, command);
        }
    }
}
