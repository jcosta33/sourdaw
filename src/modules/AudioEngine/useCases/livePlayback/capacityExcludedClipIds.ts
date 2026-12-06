import { type LiveGraphProgrammeExclusion } from './projectLiveGraphProgramme';

/** The clips a programme dropped because their parts did not fit their strip. */
export function capacityExcludedClipIds(exclusions: readonly LiveGraphProgrammeExclusion[]): ReadonlySet<string> {
    return new Set(
        exclusions.flatMap((exclusion) => (exclusion.cause === 'clip-capacity' ? [exclusion.subjectId] : []))
    );
}
