import {
    desktopWindowControls,
    usesFramelessWindowChrome,
    usesWindowControlsOverlayChrome,
} from '#/utils/desktopBridge';

export type WindowChromeControls = {
    /** True only on the frameless Linux build, where these controls exist at all. */
    readonly frameless: boolean;
    /** True only on the macOS build, where the native controls overlay the title-bar band. */
    readonly windowControlsOverlay: boolean;
    readonly minimize: () => Promise<void>;
    /** Maximizes or restores; resolves with the resulting maximized state. */
    readonly toggleMaximize: () => Promise<boolean>;
    readonly close: () => Promise<void>;
    readonly isMaximized: () => Promise<boolean>;
    /** Subscribe to maximize/restore transitions. Returns the unsubscribe function. */
    readonly listenMaximized: (callback: (maximized: boolean) => void) => () => void;
    readonly isFullScreen: () => Promise<boolean>;
    /** Subscribe to native full-screen transitions. Returns the unsubscribe function. */
    readonly listenFullScreen: (callback: (fullScreen: boolean) => void) => () => void;
};

/**
 * The desktop window-chrome surface behind the header's title-bar row: which
 * platform chrome the shell runs, the frameless Linux build's controls, and the
 * window's full-screen state.
 *
 * The desktop bridge is confined to the repository layer, so the header view
 * reaches the shell's window through here and the use case above it rather than
 * importing the IPC seam itself.
 */
export function getWindowChromeControls(): WindowChromeControls {
    return {
        frameless: usesFramelessWindowChrome(),
        windowControlsOverlay: usesWindowControlsOverlayChrome(),
        minimize: () => desktopWindowControls().minimize(),
        toggleMaximize: () => desktopWindowControls().toggleMaximize(),
        close: () => desktopWindowControls().close(),
        isMaximized: () => desktopWindowControls().isMaximized(),
        listenMaximized: (callback) => desktopWindowControls().listenMaximized(callback),
        isFullScreen: () => desktopWindowControls().isFullScreen(),
        listenFullScreen: (callback) => desktopWindowControls().listenFullScreen(callback),
    };
}
