import { getDrawableColor, mixTrackMarkColor } from '#/utils/UI/trackMarkColor';

const NEUTRAL_COLOR = 'var(--color-text-tertiary)';

/** A track's own colour, or the neutral one for a track without a drawable one. */
export function getTintColor(trackColor: string): string {
    return getDrawableColor(trackColor) ?? NEUTRAL_COLOR;
}

/** A track's colour as its lines and marks take it in either theme; neutral without a drawable one. */
export function getLineColor(trackColor: string): string {
    const color = getDrawableColor(trackColor);
    if (color === null) {
        return NEUTRAL_COLOR;
    }
    return mixTrackMarkColor(color, '--routing-line-min-lightness', '--routing-line-max-lightness');
}
