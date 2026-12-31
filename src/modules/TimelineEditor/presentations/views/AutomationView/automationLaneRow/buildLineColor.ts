import { getDrawableColor, mixTrackMarkColor } from '#/utils/UI/trackMarkColor';

/**
 * A lane or track colour as the graph draws it, held in lightness so it reads on the lane. A colour that cannot
 * be read here, such as a `var()`, is mixed as it stands.
 */
export const buildLineColor = (color: string): string =>
    mixTrackMarkColor(
        getDrawableColor(color) ?? color,
        '--automation-line-min-lightness',
        '--automation-line-max-lightness'
    );
