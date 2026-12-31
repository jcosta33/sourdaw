import { limitChroma, parseCssColor } from '#/utils/UI/signalInk';

const NEUTRAL_COLOR = 'var(--color-text-tertiary)';

// A stronger colour lies so far outside sRGB that, mixed and clipped, it can read under 3:1.
const MAX_CHROMA = 0.2;

/** A stored colour as the panel may draw it, `color(srgb R G B)`; null for none, or one that cannot be read. */
export function getDrawableColor(storedColor: string | null): string | null {
    const parsed = parseCssColor(storedColor ?? '');
    const capped = parsed ? limitChroma(parsed, MAX_CHROMA) : null;
    if (!capped?.every((channel) => Number.isFinite(channel))) {
        return null;
    }
    // Unclamped, since clamping a colour outside sRGB before it is mixed greys it. The alpha is left behind,
    // as a see-through colour would fade into the floor.
    const [red, green, blue] = capped;
    return `color(srgb ${red} ${green} ${blue})`;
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
