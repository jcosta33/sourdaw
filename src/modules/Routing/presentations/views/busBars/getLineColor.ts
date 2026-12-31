import { clampRgba, parseCssColor } from '#/utils/UI/signalInk';

const NEUTRAL_COLOR = 'var(--color-text-tertiary)';

/** A stored colour as the panel may draw it, `#rrggbb`; null for none, or one that cannot be read. */
export function getDrawableColor(storedColor: string | null): string | null {
    const parsed = parseCssColor(storedColor ?? '');
    if (!parsed?.every((channel) => Number.isFinite(channel))) {
        return null;
    }
    // The alpha is left behind: a see-through colour would fade into the floor.
    const pairs = clampRgba(parsed)
        .slice(0, 3)
        .map((channel) =>
            Math.round(channel * 255)
                .toString(16)
                .padStart(2, '0')
        );
    return `#${pairs.join('')}`;
}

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
    const mixed = `color-mix(in oklab, ${color} 62%, var(--color-mixer-track-mark-mix))`;
    // Held so that a very bright or very dark track colour still stands off the floor and its own column tint.
    const lightness = 'clamp(var(--routing-line-min-lightness), l, var(--routing-line-max-lightness))';
    return `oklch(from ${mixed} ${lightness} c h)`;
}
