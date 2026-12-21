import { getChordVocabularyPatterns } from './getChordVocabularyPatterns';
import { type PlacedRoot, placeRoot } from './placeRoot';

/** Every bare root at a position in one segment, whatever command its words belong to. */
export function readBareRootPositions(segment: string): PlacedRoot[] {
    return Array.from(segment.matchAll(getChordVocabularyPatterns().bareRoot)).flatMap((root) =>
        placeRoot(segment, root, root.index + root[0].length, root[0])
    );
}
