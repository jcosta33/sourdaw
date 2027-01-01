import { limitChroma, parseCssColor } from './signalInk';

// Stronger colours, once mixed and clipped to sRGB, can read under 3:1.
const MAX_CHROMA = 0.2;

/** A stored colour as a view may draw it, `color(srgb R G B)`; null for none, or one that cannot be read. */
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

/** A colour as lines and marks take it: pulled toward the theme's mark ink, its lightness held between two tokens. */
export function mixTrackMarkColor(color: string, minLightness: string, maxLightness: string): string {
    const mixed = `color-mix(in oklab, ${color} 62%, var(--color-mixer-track-mark-mix))`;
    // Held so that a very bright or very dark colour still stands off its ground.
    const lightness = `clamp(var(${minLightness}), l, var(${maxLightness}))`;
    return `oklch(from ${mixed} ${lightness} c h)`;
}
