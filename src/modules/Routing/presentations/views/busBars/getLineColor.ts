import { clampRgba, parseCssColor } from '#/utils/UI/signalInk';

const NEUTRAL_COLOR = 'var(--color-text-tertiary)';

// A project may hold any string as a colour, and the parser reads more than CSS does: `.` as a number, hex
// without `#`, text around an `oklch()`. Only what CSS itself reads gets through to it.
const NUMBER = String.raw`(?:\d*\.)?\d+`;
const PORTION = `${NUMBER}%?`;
const HEX_FORM = /^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/iu;
const OKLCH_FORM = new RegExp(
    String.raw`^oklch\(\s*${PORTION}\s+${NUMBER}\s+${NUMBER}(?:\s*/\s*${PORTION})?\s*\)$`,
    'u'
);
const RGB_COMMAS = String.raw`\s*,\s*${NUMBER}\s*,\s*${NUMBER}(?:\s*,\s*${PORTION})?`;
const RGB_SPACES = String.raw`\s+${NUMBER}\s+${NUMBER}(?:\s*/\s*${PORTION})?`;
const RGB_FORM = new RegExp(String.raw`^rgba?\(\s*${NUMBER}(?:${RGB_COMMAS}|${RGB_SPACES})\s*\)$`, 'u');
const CSS_FORMS = [HEX_FORM, OKLCH_FORM, RGB_FORM];

/** `#rgba` written out as `#rrggbbaa`, the form the parser reads; anything else as it is. */
function writeOutShortAlpha(color: string): string {
    const digits = /^#([\da-f]{4})$/iu.exec(color)?.[1];
    return digits === undefined ? color : `#${digits.replaceAll(/./gu, '$&$&')}`;
}

/** A stored colour as the panel may draw it, fully opaque; null for none, or one that cannot be read. */
export function getDrawableColor(storedColor: string | null): string | null {
    const color = storedColor?.trim() ?? '';
    if (!CSS_FORMS.some((form) => form.test(color))) {
        return null;
    }

    const parsed = parseCssColor(writeOutShortAlpha(color));
    if (!parsed?.every((channel) => Number.isFinite(channel))) {
        return null;
    }
    if (parsed[3] >= 1) {
        return color;
    }

    // A see-through colour would fade into the floor, so its own colour is drawn without the alpha.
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
