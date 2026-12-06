import { type AudioGraphCommand } from '../../models/AudioGraphBackend';

import { type NativeClipProgrammeSource } from './nativeLiveGraphSessionState';
import { type LiveGraphProgrammeExclusion } from './projectLiveGraphProgramme';

/** The clips a programme dropped because their parts did not fit their strip. */
export function capacityExcludedClipIds(exclusions: readonly LiveGraphProgrammeExclusion[]): ReadonlySet<string> {
    return new Set(
        exclusions.flatMap((exclusion) => (exclusion.cause === 'clip-capacity' ? [exclusion.subjectId] : []))
    );
}

/**
 * What a loop edit re-places the play's clips from
 * (`replaceNativeLiveClipProgramme`): the tracks and clock the play started
 * with, the strips its installed batch scheduled clips on, and the clips that
 * programme already left out for want of slots.
 */
export function clipProgrammeSource(input: {
    topology: Readonly<{ stripTracks: NativeClipProgrammeSource['stripTracks'] }>;
    session: Readonly<{ sampleRate: number }>;
    rebound: Readonly<{ commands: readonly AudioGraphCommand[] }>;
    exclusions: readonly LiveGraphProgrammeExclusion[];
}): NativeClipProgrammeSource {
    const scheduledStripIds = new Set(
        input.rebound.commands.flatMap((command) =>
            command.kind === 'schedule-clip' ? [command.playback.trackId] : []
        )
    );
    return {
        stripTracks: input.topology.stripTracks,
        sampleRate: input.session.sampleRate,
        scheduledStripIds,
        capacityExcludedClipIds: capacityExcludedClipIds(input.exclusions),
    };
}
