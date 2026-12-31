import { type CrustAlgorithm } from '../../models/CrustPatch';

import { decodeCrustStyle } from './decodeCrustStyle';
import { STYLE_INDEX, STYLE_TO_ALGORITHM } from './helpers';

/** The style that stands for a running algorithm, or null where no style picks it. */
export function styleFromAlgorithm(algorithm: CrustAlgorithm): keyof typeof STYLE_TO_ALGORITHM | null {
    for (const index of Object.values(STYLE_INDEX)) {
        const style = decodeCrustStyle(index);

        if (style !== undefined && STYLE_TO_ALGORITHM[style] === algorithm) {
            return style;
        }
    }

    return null;
}
