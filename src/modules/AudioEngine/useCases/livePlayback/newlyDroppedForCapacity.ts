import { type NativeClipProgrammeSource } from './nativeLiveGraphSessionState';
import { type LiveGraphProgrammeExclusion } from './projectLiveGraphProgramme';

/** The clips the installed programme sounds that the new cut has no room for. */
export function newlyDroppedForCapacity(
    source: NativeClipProgrammeSource,
    exclusions: readonly LiveGraphProgrammeExclusion[]
): readonly LiveGraphProgrammeExclusion[] {
    return exclusions.filter(
        (exclusion) =>
            exclusion.cause === 'clip-capacity' &&
            source.scheduledStripIds.has(exclusion.stripId) &&
            !source.capacityExcludedClipIds.has(exclusion.subjectId)
    );
}
