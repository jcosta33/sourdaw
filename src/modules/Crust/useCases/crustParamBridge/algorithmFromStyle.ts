import { STYLE_TO_ALGORITHM } from './helpers';

type CrustStyle = keyof typeof STYLE_TO_ALGORITHM;

function isCrustStyle(value: string): value is CrustStyle {
    return Object.hasOwn(STYLE_TO_ALGORITHM, value);
}

export function algorithmFromStyle(style: string): (typeof STYLE_TO_ALGORITHM)[CrustStyle] | null {
    if (isCrustStyle(style)) {
        return STYLE_TO_ALGORITHM[style];
    }

    return null;
}
