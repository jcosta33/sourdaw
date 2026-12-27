import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { useFontRevision } from '../useFontRevision';

const installFonts = (status: 'loaded' | 'loading') => {
    const fonts = Object.assign(new EventTarget(), { status, ready: Promise.resolve() });
    Object.defineProperty(document, 'fonts', { configurable: true, value: fonts });
    return fonts;
};

const settle = async (fonts: { ready: Promise<void> }): Promise<void> => {
    await act(async () => {
        await fonts.ready;
    });
};

const finishLoading = (fonts: EventTarget): void => {
    act(() => {
        fonts.dispatchEvent(new Event('loadingdone'));
    });
};

describe('useFontRevision', () => {
    afterEach(() => {
        Reflect.deleteProperty(document, 'fonts');
    });

    it('holds still on a page with no font set', () => {
        const { result } = renderHook(() => useFontRevision());
        const first = result.current;

        expect(renderHook(() => useFontRevision()).result.current).toBe(first);
    });

    it('holds still for fonts already loaded, and counts a later load', async () => {
        const fonts = installFonts('loaded');
        const { result } = renderHook(() => useFontRevision());
        const first = result.current;

        await settle(fonts);
        expect(result.current).toBe(first);

        finishLoading(fonts);
        expect(result.current).toBe(first + 1);
    });

    it('counts the load that was under way at the first reading', async () => {
        const fonts = installFonts('loading');
        const { result } = renderHook(() => useFontRevision());
        const first = result.current;

        await settle(fonts);

        expect(result.current).toBe(first + 1);
    });

    it('shows a caller that mounts after a load the count of it', () => {
        const fonts = installFonts('loaded');
        const earlier = renderHook(() => useFontRevision());
        const first = earlier.result.current;
        earlier.unmount();

        finishLoading(fonts);

        expect(renderHook(() => useFontRevision()).result.current).toBe(first + 1);
    });
});
