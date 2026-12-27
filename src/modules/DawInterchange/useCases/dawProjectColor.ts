import { clampRgba, parseCssColor } from '#/utils/UI/signalInk';

/**
 * DAWproject `Track@color` is an sRGB hex colour (`#rrggbb`). Sourdaw stores
 * palette colours as `oklch(...)`, which foreign DAWs cannot read and Sourdaw's
 * own parser used to reject — converting through the same OKLab→sRGB path the
 * canvas renderer uses keeps the exported swatch visually faithful and hex
 * round-trippable. Hex strings pass through verbatim so re-import is exact.
 */
const DEFAULT_EXPORT_COLOR = '#64748b';

function channelToHex(channel: number): string {
    return Math.round(channel * 255)
        .toString(16)
        .padStart(2, '0');
}

function cssColorToHex(color: string): string | null {
    const trimmed = color.trim();
    if (trimmed.startsWith('#')) {
        return trimmed;
    }
    const rgba = parseCssColor(trimmed);
    if (!rgba) {
        return null;
    }
    const [red, green, blue] = clampRgba(rgba);
    if (![red, green, blue].every(Number.isFinite)) {
        return null;
    }
    return `#${channelToHex(red)}${channelToHex(green)}${channelToHex(blue)}`;
}

function serializeDawProjectTrackColor(color: string): string {
    return cssColorToHex(color) ?? DEFAULT_EXPORT_COLOR;
}

function parseDawProjectTrackColor(
    rawColor: string | null,
    fallbackColor: string
): { color: string; supported: boolean } {
    if (!rawColor || rawColor.trim() === '') {
        return { color: fallbackColor, supported: true };
    }
    const hex = cssColorToHex(rawColor);
    if (hex === null) {
        return { color: fallbackColor, supported: false };
    }
    return { color: hex, supported: true };
}

export const dawProjectTrackColor = {
    serialize: serializeDawProjectTrackColor,
    parse: parseDawProjectTrackColor,
};
