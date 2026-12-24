import { resolveToken } from '#/utils/UI/resolveToken';

import { type RulerTextKind } from './rulerFlagLayout';

/** For a platform without a 2D canvas to measure with. */
const ESTIMATED_CHARACTER_WIDTH = 6.5;

/** The font the ruler draws each kind of text in. */
export function getRulerFont(kind: RulerTextKind): string {
    if (kind === 'number') {
        return `400 11px ${resolveToken('--font-mono', 'monospace')}`;
    }
    return `400 11px ${resolveToken('--font-sans', 'sans-serif')}`;
}

/** Measures ruler text; `fontRevision` makes a late web font measure again. */
export function createRulerTextMeasure(fontRevision: number): (text: string, kind: RulerTextKind) => number {
    const context = document.createElement('canvas').getContext('2d');
    const widths = new Map<string, number>();

    return (text, kind) => {
        if (!context) {
            return text.length * ESTIMATED_CHARACTER_WIDTH;
        }
        const key = `${String(fontRevision)}:${kind}:${text}`;
        const known = widths.get(key);
        if (known !== undefined) {
            return known;
        }
        context.font = getRulerFont(kind);
        const { width } = context.measureText(text);
        widths.set(key, width);
        return width;
    };
}
