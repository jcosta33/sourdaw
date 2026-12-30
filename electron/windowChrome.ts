import type { BrowserWindowConstructorOptions } from 'electron';

type WindowChromeOptions = Pick<
    BrowserWindowConstructorOptions,
    'frame' | 'titleBarOverlay' | 'titleBarStyle' | 'trafficLightPosition'
>;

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
            // Centres the traffic lights in the project bar, 14px in from its left edge.
            trafficLightPosition: { x: 20, y: 18 },
        };
    }
    if (platform === 'linux') {
        return { frame: false };
    }
    return {};
};
