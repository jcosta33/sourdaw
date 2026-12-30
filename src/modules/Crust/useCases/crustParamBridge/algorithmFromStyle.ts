import { type CrustAlgorithm } from '../../models/CrustPatch';

import { STYLE_TO_ALGORITHM } from './helpers';

type CrustStyle = keyof typeof STYLE_TO_ALGORITHM;

const isCrustStyle = (value: string): value is CrustStyle => Object.hasOwn(STYLE_TO_ALGORITHM, value);

export function algorithmFromStyle(style: string): (typeof STYLE_TO_ALGORITHM)[CrustStyle] | null {
    if (isCrustStyle(style)) {
        return STYLE_TO_ALGORITHM[style];
    }

    return null;
}

/** The style that stands for a running algorithm, or null where no style picks it. */
export function styleFromAlgorithm(algorithm: CrustAlgorithm): CrustStyle | null {
    const styles = Object.keys(STYLE_TO_ALGORITHM).filter(isCrustStyle);

    return styles.find((style) => STYLE_TO_ALGORITHM[style] === algorithm) ?? null;
}
