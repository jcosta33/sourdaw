import { projectDocumentWithoutCommandCheckpointOrSaveWrites } from './projectDocumentWithoutCommandCheckpointOrSaveWrites';
import { rootRevisionMatching } from './projectRevisionMatchesLiveIgnoringCommandCheckpoint';

/**
 * Check a document witness across sessions, where revision epochs cannot survive. Only a forward
 * advance consisting of Save and checkpoint writes is allowed on the root. The caller must prove
 * canonical project and branch identity before using this result as historical context.
 */
export function durableDocumentMatchesLiveIgnoringSaveWrites(witness: string): boolean {
    try {
        return rootRevisionMatching.matchesDurableWithin(witness, projectDocumentWithoutCommandCheckpointOrSaveWrites);
    } catch {
        // An unreadable history cannot prove that the only intervening writes were Save metadata.
        return false;
    }
}
