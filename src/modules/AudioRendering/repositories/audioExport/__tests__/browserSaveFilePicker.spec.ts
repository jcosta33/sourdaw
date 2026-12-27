import { afterEach, describe, expect, it, vi } from 'vitest';

import { hasBrowserSaveFilePicker } from '../browserSaveFilePicker';

describe('hasBrowserSaveFilePicker', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('is true when the browser exposes a callable Save File picker', () => {
        vi.stubGlobal('showSaveFilePicker', vi.fn());

        expect(hasBrowserSaveFilePicker()).toBe(true);
    });

    it.each([
        ['absent', undefined],
        ['not callable', {}],
    ])('is false when the browser Save File picker is %s', (_label, picker) => {
        vi.stubGlobal('showSaveFilePicker', picker);

        expect(hasBrowserSaveFilePicker()).toBe(false);
    });
});
