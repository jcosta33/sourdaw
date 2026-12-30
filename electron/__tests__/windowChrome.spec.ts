import { describe, expect, it } from 'vitest';

import { getWindowButtonPosition, getWindowChromeOptions } from '../windowChrome.js';

describe('getWindowButtonPosition', () => {
    it.each([
        [1, 18],
        [2, 43],
    ])('centres the 14px window buttons on the project bar at interface size %s', (displayScale, y) => {
        expect(getWindowButtonPosition(displayScale)).toEqual({ x: 20, y });
    });
});

describe('getWindowChromeOptions', () => {
    it('extends macOS content into the title bar while retaining native window controls', () => {
        expect(getWindowChromeOptions('darwin')).toEqual({
            titleBarOverlay: true,
            titleBarStyle: 'hiddenInset',
            trafficLightPosition: { x: 20, y: 18 },
        });
    });

    it('goes frameless on linux, where the app draws its own window controls', () => {
        expect(getWindowChromeOptions('linux')).toEqual({ frame: false });
    });

    it('keeps the native frame on win32', () => {
        expect(getWindowChromeOptions('win32')).toEqual({});
    });
});
