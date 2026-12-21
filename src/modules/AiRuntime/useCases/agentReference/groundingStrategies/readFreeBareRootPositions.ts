import { getExecutableAppActionGroundingCatalog } from '#/modules/Command/useCases';

import { isExplicitCommandClause } from './isExplicitCommandClause';
import { type BareRootPosition, readBareRootPositions } from './readBareRootPositions';
import { splitChordSegments } from './splitChordSegments';

/** Every bare root at a position in the text's segments that open no command of their own. */
export function readFreeBareRootPositions(text: string): BareRootPosition[] {
    const catalog = getExecutableAppActionGroundingCatalog();
    return splitChordSegments(text)
        .filter((segment) => !isExplicitCommandClause(segment, catalog))
        .flatMap(readBareRootPositions);
}
