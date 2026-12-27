import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { canvasFont, fillTabularText, subscribeToFontLoads, type TabularTextContext } from '../canvasFont';
import { resetResolvedTokenCache } from '../resolveToken';

const SANS_LIST = "'Inter Variable', -apple-system, sans-serif";
const MONO_LIST = "'JetBrains Mono Variable', ui-monospace, monospace";

const setToken = (property: string, value: string): void => {
    document.documentElement.style.setProperty(property, value);
};

const clearTokens = (): void => {
    document.documentElement.style.removeProperty('--font-sans');
    document.documentElement.style.removeProperty('--font-mono');
};

beforeEach(() => {
    clearTokens();
    resetResolvedTokenCache();
});

afterEach(() => {
    clearTokens();
    resetResolvedTokenCache();
    Reflect.deleteProperty(document, 'fonts');
});

describe('canvasFont', () => {
    it('reads the sans family list from the --font-sans token', () => {
        setToken('--font-sans', SANS_LIST);

        expect(canvasFont({ family: 'sans', sizePx: 9 })).toBe(`500 9px ${SANS_LIST}`);
    });

    it('reads the mono family list from the --font-mono token', () => {
        setToken('--font-mono', MONO_LIST);

        expect(canvasFont({ family: 'mono', sizePx: 11 })).toBe(`500 11px ${MONO_LIST}`);
    });

    it.each([
        [13, 500],
        [14, 400],
        [17, 400],
        [18, 300],
    ])('takes the weight from the on-screen size: %ipx is %i', (sizePx, weight) => {
        setToken('--font-sans', SANS_LIST);

        expect(canvasFont({ family: 'sans', sizePx })).toBe(`${weight} ${sizePx}px ${SANS_LIST}`);
    });

    it('prefixes italic before the weight', () => {
        setToken('--font-mono', MONO_LIST);

        expect(canvasFont({ family: 'mono', sizePx: 12, italic: true })).toBe(`italic 500 12px ${MONO_LIST}`);
    });

    it('falls back to the generic family when the sans token is unset', () => {
        expect(canvasFont({ family: 'sans', sizePx: 9 })).toBe('500 9px sans-serif');
    });

    it('falls back to the generic family when the mono token is unset', () => {
        expect(canvasFont({ family: 'mono', sizePx: 9 })).toBe('500 9px monospace');
    });

    it('picks up a token change once the cache is reset', () => {
        setToken('--font-sans', SANS_LIST);
        expect(canvasFont({ family: 'sans', sizePx: 9 })).toBe(`500 9px ${SANS_LIST}`);

        setToken('--font-sans', 'Helvetica, sans-serif');
        resetResolvedTokenCache();

        expect(canvasFont({ family: 'sans', sizePx: 9 })).toBe('500 9px Helvetica, sans-serif');
    });
});

describe('fillTabularText', () => {
    // Barlow's 1 is narrower than its 8: digits measure 6px except 1 (3px) and 8 (7px).
    const widths: Readonly<Record<string, number>> = { '1': 3, '8': 7, '.': 2, '-': 3 };
    const measureWidth = (text: string): number => widths[text] ?? 6;

    const recordingContext = (
        textAlign: CanvasTextAlign
    ): { ctx: TabularTextContext; drawn: Array<[string, number]> } => {
        const drawn: Array<[string, number]> = [];
        const ctx: TabularTextContext = {
            textAlign,
            measureText: (text) => ({ width: measureWidth(text) }),
            fillText: (text, x) => {
                drawn.push([text, x]);
            },
        };
        return { ctx, drawn };
    };

    it('centres each digit in the widest digit advance, so equal digit counts line up', () => {
        const ones = recordingContext('left');
        fillTabularText(ones.ctx, '11', 0, 10);
        const eights = recordingContext('left');
        fillTabularText(eights.ctx, '88', 0, 10);

        // Each digit's centre is the same in both values: 3.5 and 10.5 (advance 7 per digit).
        const centres = (drawn: Array<[string, number]>): number[] =>
            drawn.map(([text, x]) => x + measureWidth(text) / 2);
        expect(centres(ones.drawn)).toEqual([3.5, 10.5]);
        expect(centres(eights.drawn)).toEqual([3.5, 10.5]);
    });

    it('starts a run at x for left and start alignment', () => {
        for (const align of ['left', 'start'] as const) {
            const { ctx, drawn } = recordingContext(align);
            fillTabularText(ctx, '8', 20, 10);

            expect(drawn).toEqual([['8', 20]]);
        }
    });

    it('centres the whole run on x for center alignment and restores textAlign', () => {
        const { ctx, drawn } = recordingContext('center');
        fillTabularText(ctx, '11', 20, 10);

        // The run is 14px wide (two 7px advances), so it starts at 13 and the 1s sit at 15 and 22.
        expect(drawn).toEqual([
            ['1', 15],
            ['1', 22],
        ]);
        expect(ctx.textAlign).toBe('center');
    });

    it('ends a run at x for right and end alignment and restores textAlign', () => {
        for (const align of ['right', 'end'] as const) {
            const { ctx, drawn } = recordingContext(align);
            fillTabularText(ctx, '11', 20, 10);

            // The run starts at 6, so the 1s sit at 8 and 15.
            expect(drawn).toEqual([
                ['1', 8],
                ['1', 15],
            ]);
            expect(ctx.textAlign).toBe(align);
        }
    });

    it('measures each digit once per call and reuses that width when drawing it', () => {
        const measureText = vi.fn((text: string) => ({ width: measureWidth(text) }));
        const ctx: TabularTextContext = { textAlign: 'left', measureText, fillText: () => undefined };

        fillTabularText(ctx, '12.5', 0, 10);

        // Ten digits for the advance width, then one measure for the '.' cell. Drawing reuses the digit widths.
        expect(measureText).toHaveBeenCalledTimes(11);
    });

    it('keeps a non-digit at its own width', () => {
        const { ctx, drawn } = recordingContext('left');
        fillTabularText(ctx, '-1', 0, 10);

        // The minus is 3px wide and starts the run; the digit cell begins at 3 and centres its 3px 1 at 5.
        expect(drawn).toEqual([
            ['-', 0],
            ['1', 5],
        ]);
    });
});

describe('subscribeToFontLoads', () => {
    const stubFontSet = (): EventTarget => {
        const fonts = new EventTarget();
        Object.defineProperty(document, 'fonts', { value: fonts, configurable: true });
        return fonts;
    };

    it('calls onLoaded on every loadingdone event', () => {
        const fonts = stubFontSet();
        const onLoaded = vi.fn();

        subscribeToFontLoads(onLoaded);
        fonts.dispatchEvent(new Event('loadingdone'));
        fonts.dispatchEvent(new Event('loadingdone'));

        expect(onLoaded).toHaveBeenCalledTimes(2);
    });

    it('stops calling onLoaded after unsubscribe', () => {
        const fonts = stubFontSet();
        const onLoaded = vi.fn();

        const unsubscribe = subscribeToFontLoads(onLoaded);
        unsubscribe();
        fonts.dispatchEvent(new Event('loadingdone'));

        expect(onLoaded).not.toHaveBeenCalled();
    });

    it('returns a no-op unsubscribe where document.fonts is absent', () => {
        expect('fonts' in document).toBe(false);
        const onLoaded = vi.fn();

        const unsubscribe = subscribeToFontLoads(onLoaded);
        expect(() => {
            unsubscribe();
        }).not.toThrow();
        expect(onLoaded).not.toHaveBeenCalled();
    });
});
