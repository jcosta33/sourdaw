import { type AudioGraphCommand } from '../../models/AudioGraphBackend';

import { type NativeClipProgrammeSource } from './nativeLiveGraphSessionState';

/**
 * What a loop edit re-places the play's clips from
 * (`replaceNativeLiveClipProgramme`): the tracks and clock the play started
 * with, and the strips its installed batch scheduled clips on.
 */
export function clipProgrammeSource(input: {
    topology: Readonly<{ stripTracks: NativeClipProgrammeSource['stripTracks'] }>;
    session: Readonly<{ sampleRate: number }>;
    rebound: Readonly<{ commands: readonly AudioGraphCommand[] }>;
}): NativeClipProgrammeSource {
    const scheduledStripIds = new Set(
        input.rebound.commands.flatMap((command) =>
            command.kind === 'schedule-clip' ? [command.playback.trackId] : []
        )
    );
    return { stripTracks: input.topology.stripTracks, sampleRate: input.session.sampleRate, scheduledStripIds };
}
