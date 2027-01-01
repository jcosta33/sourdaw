import { type AudioGraphCommand } from '../../models/AudioGraphBackend';

/**
 * The tracks this batch tells the engine to sound, read back off the batch
 * itself.
 *
 * One record of the split, rather than a second derivation beside the
 * producer's: whatever the engine was told to contribute is exactly what Web
 * Audio stops letting out.
 */
export function carriedStripIds(commands: readonly AudioGraphCommand[]): ReadonlySet<string> {
    return new Set(
        commands.flatMap((command) =>
            command.kind === 'create-track-strip' && command.contributesAudio ? [command.trackId] : []
        )
    );
}
