import { projectDocumentWithoutCommandCheckpointOrSaveWrites } from './projectDocumentWithoutCommandCheckpointOrSaveWrites';
import { rootRevisionMatching } from './projectRevisionMatchesLiveIgnoringCommandCheckpoint';

/**
 * True when the root document advanced from `expectedHeads` solely through Save and
 * checkpoint writes, independent of non-root branch document membership or epochs.
 */
export function rootHeadsMatchLiveIgnoringSaveWrites(expectedHeads: readonly string[]): boolean {
    try {
        return rootRevisionMatching.matchesRootHeadsWithin(
            expectedHeads,
            projectDocumentWithoutCommandCheckpointOrSaveWrites
        );
    } catch {
        return false;
    }
}
