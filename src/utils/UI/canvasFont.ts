import { resolveToken } from './resolveToken';

export type CanvasFontSpec = {
    readonly family: 'sans' | 'mono';
    readonly sizePx: number;
    readonly weight?: 400 | 450 | 500;
    readonly italic?: boolean;
};

const FAMILY_TOKENS = {
    sans: { property: '--font-sans', fallback: 'sans-serif' },
    mono: { property: '--font-mono', fallback: 'monospace' },
} as const;

/**
 * Returns the canvas `font` shorthand for a token-backed family. Canvas cannot
 * read `var(--font-…)`, so the family list is resolved from the same tokens the
 * DOM uses.
 */
export function canvasFont(spec: CanvasFontSpec): string {
    const { property, fallback } = FAMILY_TOKENS[spec.family];
    const family = resolveToken(property, fallback);
    const weight = spec.weight ?? 400;

    let style = '';
    if (spec.italic) {
        style = 'italic ';
    }

    return `${style}${weight} ${spec.sizePx}px ${family}`;
}

/**
 * Calls `onLoaded` each time a font face finishes loading. Faces load lazily, so
 * a script subset such as Cyrillic can arrive long after first paint, and a
 * canvas drawn before then must be repainted.
 */
export function subscribeToFontLoads(onLoaded: () => void): () => void {
    if (!('fonts' in document)) {
        return () => undefined;
    }

    const fonts = document.fonts;
    fonts.addEventListener('loadingdone', onLoaded);

    return () => {
        fonts.removeEventListener('loadingdone', onLoaded);
    };
}
