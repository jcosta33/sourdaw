import type { WaylandStay } from './linuxDisplayServer.js';

const RESTART_BY_HAND =
    'Plugin editors need X11. Quit Sourdaw and start it again with --ozone-platform=x11. On a Wayland desktop this runs Sourdaw through XWayland.';

const userChoseRefusal = (platformArgument: string): string => {
    // An empty or x11 value cannot be why this process is on Wayland.
    const passed = platformArgument === '' || platformArgument === 'x11' ? 'wayland' : platformArgument;
    return `Plugin editors need X11, but Sourdaw was started with --ozone-platform=${passed}. Quit Sourdaw and start it again without that option.`;
};

/**
 * Why plugin editors cannot be embedded under the running window system, as a
 * sentence for the musician, or undefined when they can.
 *
 * On Linux an editor embeds into an X11 window. On native Wayland the window
 * handle Electron reports is a counter, not a window id, so it must never
 * reach a plugin.
 */
export const pluginEditorEmbeddingRefusal = (
    platform: NodeJS.Platform,
    ozonePlatform: string,
    stay: WaylandStay | undefined
): string | undefined => {
    if (platform !== 'linux' || ozonePlatform === 'x11') {
        return undefined;
    }
    if (stay?.reason === 'user-chose') {
        return userChoseRefusal(stay.platformArgument);
    }
    if (stay?.reason === 'no-x-server') {
        return 'Plugin editors need X11, and Sourdaw could not connect to an X server on this computer when it started. Check that XWayland is installed and running, then restart Sourdaw.';
    }
    return RESTART_BY_HAND;
};
