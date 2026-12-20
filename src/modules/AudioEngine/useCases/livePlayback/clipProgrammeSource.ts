import { type AudioGraphCommand } from '../../models/AudioGraphBackend';
import { type EngineTransportMaps } from '../../models/EngineTransportPosition';

import { capacityExcludedClipIds } from './capacityExcludedClipIds';
import { installedClipCounts } from './installedClipCounts';
import { type NativeClipProgrammeSource } from './nativeLiveGraphSessionState';
import { type LiveGraphProgrammeExclusion } from './projectLiveGraphProgramme';

/**
 * Seed the installed clip snapshot from the play's actual batch. Applied
 * moves update its rows; scheduled strip ownership survives an empty strip.
 */
export function clipProgrammeSource(input: {
    topology: Readonly<{ stripTracks: NativeClipProgrammeSource['stripTracks'] }>;
    session: Readonly<{ sampleRate: number; transportMaps: EngineTransportMaps }>;
    rebound: Readonly<{ commands: readonly AudioGraphCommand[] }>;
    exclusions: readonly LiveGraphProgrammeExclusion[];
    projectedFlatTempoBpm?: number;
    tempoReprojectionSafe?: boolean;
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
        installedClipCounts: installedClipCounts(input.rebound.commands),
        flatTempoBpm:
            input.session.transportMaps.tempo.length === 1 &&
            input.session.transportMaps.tempo[0]?.startSeconds === 0 &&
            input.session.transportMaps.tempo[0].beatsPerMinute === input.projectedFlatTempoBpm
                ? input.projectedFlatTempoBpm
                : null,
        capacityExcludedClipIds: capacityExcludedClipIds(input.exclusions),
        tempoReprojectionSafe: input.tempoReprojectionSafe === true,
    };
}
