import { algorithmOfStyle, isCrustStyle } from '../../models/CrustStyle';

export function algorithmFromStyle(style: string): ReturnType<typeof algorithmOfStyle> | null {
    if (isCrustStyle(style)) {
        return algorithmOfStyle(style);
    }

    return null;
}
