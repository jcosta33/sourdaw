import { resolveToken } from './resolveToken';

export type CanvasFontSpec = {
    readonly family: 'sans' | 'mono';
    /**
     * The on-screen size in CSS px, the size the canvas is laid out at. It is not multiplied by the
     * device pixel ratio: the weight follows what the reader sees, and density does not change it.
     */
    readonly sizePx: number;
    readonly italic?: boolean;
};

const FAMILY_TOKENS = {
    sans: { property: '--font-sans', fallback: 'sans-serif' },
    mono: { property: '--font-mono', fallback: 'monospace' },
} as const;

/**
 * The text weight for an on-screen size, the same rule the stylesheet applies through
 * `--weight-*` in tokens.css: up to 13px is 500, 14 to 17px is 400, 18px and up is 300.
 */
export function textWeightForSizePx(sizePx: number): 300 | 400 | 500 {
    if (sizePx < 14) {
        return 500;
    }
    if (sizePx < 18) {
        return 400;
    }
    return 300;
}

/**
 * Returns the canvas `font` shorthand for a token-backed family. Canvas cannot
 * read `var(--font-…)`, so the family list is resolved from the same tokens the
 * DOM uses. The weight follows the size (see `textWeightForSizePx`).
 */
export function canvasFont(spec: CanvasFontSpec): string {
    const { property, fallback } = FAMILY_TOKENS[spec.family];
    const family = resolveToken(property, fallback);
    const weight = textWeightForSizePx(spec.sizePx);

    let style = '';
    if (spec.italic) {
        style = 'italic ';
    }

    return `${style}${weight} ${spec.sizePx}px ${family}`;
}

/** The part of a canvas context that tabular text reads and draws with. */
export type TabularTextContext = {
    readonly textAlign: CanvasTextAlign;
    measureText(text: string): { readonly width: number };
    fillText(text: string, x: number, y: number): void;
};

const DIGITS = '0123456789';

/**
 * Draws text with tabular digits. Canvas has no tabular figures, and a narrow glyph such as Barlow's 1
 * leaves a changing value shifting as it changes. Each digit is centred in an advance equal to the widest
 * digit, so equal digit counts occupy equal widths. Other characters keep their own width. `ctx.textAlign`
 * places the whole run, and is restored afterwards.
 */
export function fillTabularText(ctx: TabularTextContext, text: string, x: number, y: number): void {
    const digitWidths = new Map(Array.from(DIGITS).map((digit) => [digit, ctx.measureText(digit).width]));
    const digitAdvance = Math.max(...digitWidths.values());
    const cells = Array.from(text).map((character) => {
        const glyphWidth = digitWidths.get(character);
        if (glyphWidth !== undefined) {
            return { character, glyphWidth, advance: digitAdvance };
        }
        return { character, glyphWidth, advance: ctx.measureText(character).width };
    });
    const totalWidth = cells.reduce((sum, cell) => sum + cell.advance, 0);

    const startX = runStartX(ctx.textAlign, x, totalWidth);
    const previousAlign = ctx.textAlign;
    ctx.textAlign = 'left';

    let penX = startX;
    for (const cell of cells) {
        if (cell.glyphWidth === undefined) {
            ctx.fillText(cell.character, penX, y);
        } else {
            ctx.fillText(cell.character, penX + (cell.advance - cell.glyphWidth) / 2, y);
        }
        penX += cell.advance;
    }

    ctx.textAlign = previousAlign;
}

function runStartX(align: CanvasTextAlign, x: number, totalWidth: number): number {
    if (align === 'center') {
        return x - totalWidth / 2;
    }
    if (align === 'right' || align === 'end') {
        return x - totalWidth;
    }
    return x;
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
