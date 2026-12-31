/**
 * Decibels as a person types them. A decimal comma, a typographic minus and a trailing `dB` are read, `-inf` and
 * `-∞` are silence (`-Infinity`), and any other text is `null`.
 */
export function readTypedDecibels(text: string): number | null {
    // A decimal comma and a typographic minus say the same figure.
    const figure = text
        .trim()
        .replace(/\s*db$/i, '')
        .replaceAll(',', '.')
        .replace(/^\u2212/, '-');
    if (/^-\s*(?:∞|inf)$/i.test(figure)) {
        return Number.NEGATIVE_INFINITY;
    }
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(figure)) {
        return null;
    }
    return Number(figure);
}
