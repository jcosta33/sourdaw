/**
 * Why plugin editors cannot be embedded under the running window system, as a
 * sentence for the musician, or undefined when they can.
 *
 * On Linux an editor embeds into an X11 window. On native Wayland the window
 * handle Electron reports is a counter, not a window id, so it must never
 * reach a plugin.
 */
export const pluginEditorEmbeddingRefusal = (platform: NodeJS.Platform, ozonePlatform: string): string | undefined => {
    if (platform !== 'linux' || ozonePlatform === 'x11') {
        return undefined;
    }
    return 'Plugin editors need X11. Quit Sourdaw and start it again with --ozone-platform=x11. On a Wayland desktop this runs Sourdaw through XWayland.';
};
