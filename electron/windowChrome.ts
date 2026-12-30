import type { BrowserWindowConstructorOptions, Point } from 'electron';

type WindowChromeOptions = Pick<
    BrowserWindowConstructorOptions,
    'frame' | 'titleBarOverlay' | 'titleBarStyle' | 'trafficLightPosition'
>;

/**
 * The buttons are 14px high and stay that size, while the project bar's middle stands 25px from the window's top at
 * 100% and moves with the interface size.
 */
export const getWindowButtonPosition = (displayScale: number): Point => ({
    x: 20,
    y: Math.round(25 * displayScale - 7),
});

/**
 * The window chrome contract, per platform.
 *
 * - macOS shares its title-bar band with the content through the
 *   window-controls overlay and keeps the native traffic-light controls.
 * - Linux is frameless: the renderer draws its own minimize/maximize/close
 *   inside the header row (`WindowControls`), which is also the drag region.
 * - Every other platform keeps the fully native frame.
 */
export const getWindowChromeOptions = (platform: NodeJS.Platform): WindowChromeOptions => {
    if (platform === 'darwin') {
        return {
            titleBarOverlay: true,
            titleBarStyle: 'hiddenInset',
            trafficLightPosition: getWindowButtonPosition(1),
        };
    }
    if (platform === 'linux') {
        return { frame: false };
    }
    return {};
};
