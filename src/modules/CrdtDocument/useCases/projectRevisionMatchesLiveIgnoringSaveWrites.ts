import { rootRevisionMatching } from './projectRevisionMatchesLiveIgnoringCommandCheckpoint';

import { projectDocumentWithoutCommandCheckpointOrSaveWrites } from './projectDocumentWithoutCommandCheckpointOrSaveWrites';

/**
 * As `projectRevisionMatchesLiveIgnoringCommandCheckpoint`, and also tolerating what a save writes
 * into root: the save timestamp (`projectMeta.updatedAt`) and the active arrangement's copy of the
 * live slots. A save between capture and check is then no project change, while every other
 * `projectMeta` field (name, key, scale, tuning, brief, identity), the live slots themselves and the
 * active arrangement's id and name still count. For a reader that only asks "is this still the same
 * project content", which includes whether a pending proposal still matches what was approved.
 */
export function projectRevisionMatchesLiveIgnoringSaveWrites(expectedRevision: string): boolean {
    return rootRevisionMatching.matchesLiveWithin(
        expectedRevision,
        projectDocumentWithoutCommandCheckpointOrSaveWrites
    );
}
