import { getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { getChordVocabularyPatterns } from './getChordVocabularyPatterns';
import { isExplicitCommandClause } from './isExplicitCommandClause';
import { splitChordSegments } from './splitChordSegments';

/** A bare root at a position ("G at beat 4") in a segment that opens no command of its own. */
export function hasBareRootPosition(text: string): boolean {
    const catalog = getExecutableAppActionGroundingCatalog();
    const patterns = getChordVocabularyPatterns();
    return splitChordSegments(text)
        .filter((segment) => !isExplicitCommandClause(segment, catalog))
        .some((segment) =>
            Array.from(segment.matchAll(patterns.bareRoot)).some((root) =>
                patterns.afterRootPosition.test(segment.slice(root.index + root[0].length))
            )
        );
}
