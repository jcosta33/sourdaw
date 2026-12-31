import { type CrustStyle, isCrustStyle, STYLE_TO_ALGORITHM } from '../../models/CrustStyle';

export function algorithmFromStyle(style: string): (typeof STYLE_TO_ALGORITHM)[CrustStyle] | null {
    if (isCrustStyle(style)) {
        return STYLE_TO_ALGORITHM[style];
    }

    return null;
}
