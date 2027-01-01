import { getDrawableColor, mixTrackMarkColor } from '#/utils/UI/trackMarkColor';

/** A `var()` is mixed as it stands; any other colour that cannot be read would make the mix invalid CSS. */
const mixableColor = (color: string): string => {
    const drawable = getDrawableColor(color);
    if (drawable !== null) {
        return drawable;
    }
    if (color.startsWith('var(')) {
        return color;
    }
    return 'var(--color-text-tertiary)';
};

/** A lane or track colour as the graph draws it, held in lightness so it reads on the lane. */
export const buildLineColor = (color: string): string =>
    mixTrackMarkColor(mixableColor(color), '--automation-line-min-lightness', '--automation-line-max-lightness');
