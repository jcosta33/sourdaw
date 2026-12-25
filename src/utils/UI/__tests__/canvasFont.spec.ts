import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { canvasFont, subscribeToFontLoads } from '../canvasFont';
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

        expect(canvasFont({ family: 'sans', sizePx: 9 })).toBe(`400 9px ${SANS_LIST}`);
    });

    it('reads the mono family list from the --font-mono token', () => {
        setToken('--font-mono', MONO_LIST);

        expect(canvasFont({ family: 'mono', sizePx: 11 })).toBe(`400 11px ${MONO_LIST}`);
    });

    it('uses the explicit weight in place of the default', () => {
        setToken('--font-sans', SANS_LIST);

        expect(canvasFont({ family: 'sans', sizePx: 9, weight: 500 })).toBe(`500 9px ${SANS_LIST}`);
    });

    it('prefixes italic before the weight', () => {
        setToken('--font-mono', MONO_LIST);

        expect(canvasFont({ family: 'mono', sizePx: 12, weight: 450, italic: true })).toBe(
            `italic 450 12px ${MONO_LIST}`
        );
    });

    it('falls back to the generic family when the sans token is unset', () => {
        expect(canvasFont({ family: 'sans', sizePx: 9 })).toBe('400 9px sans-serif');
    });

    it('falls back to the generic family when the mono token is unset', () => {
        expect(canvasFont({ family: 'mono', sizePx: 9 })).toBe('400 9px monospace');
    });

    it('picks up a token change once the cache is reset', () => {
        setToken('--font-sans', SANS_LIST);
        expect(canvasFont({ family: 'sans', sizePx: 9 })).toBe(`400 9px ${SANS_LIST}`);

        setToken('--font-sans', 'Helvetica, sans-serif');
        resetResolvedTokenCache();

        expect(canvasFont({ family: 'sans', sizePx: 9 })).toBe('400 9px Helvetica, sans-serif');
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
