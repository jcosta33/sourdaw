import { type AudioGraphCommand } from '../../models/AudioGraphBackend';

import { type LiveVcaValues } from './nativeLiveAutomationWriterState';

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
        if (command.kind === 'set-vca-multiplier') {
            const existing = target.get(command.vcaId);
            if (existing) {
                target.set(command.vcaId, { ...existing, gain: command.multiplier });
            }
            continue;
        }
        if (command.kind === 'set-vca-mute') {
            const existing = target.get(command.vcaId);
            if (existing) {
                target.set(command.vcaId, { ...existing, muted: command.muted });
            }
            continue;
        }
        if (command.kind === 'set-vca-solo') {
            const existing = target.get(command.vcaId);
            if (existing) {
                target.set(command.vcaId, { ...existing, soloed: command.soloed });
            }
        }
    }
}
