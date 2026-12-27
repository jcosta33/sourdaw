import type { BaseWindow } from 'electron';

export type CreateEditorWindowRequest = {
    readonly label: string;
    readonly title: string;
    readonly instanceId: string;
};

/**
 * What `create` answers the addon: a handle, or a reason.
 *
 * `handle` and `error` mirror the addon's `Option` fields, which napi reads only
 * as an absent or `undefined` property. A `null` is not "none" to it: it is
 * converted as the inner type and fails the whole open.
 */
export type CreateEditorWindowResponse = {
    readonly handle?: Buffer;
    readonly parented: boolean;
    /**
     * The display scale the window was created at. The shell is the only side
     * that can measure it, and a plugin whose editor rect is in physical pixels
     * — VST3 on Windows and X11 — cannot be sized correctly without it.
     */
    readonly scaleFactor: number;
    readonly error?: string;
};

export type EditorWindowSizeRequest = {
    readonly label: string;
    readonly width: number;
    readonly height: number;
};

export type EditorWindowResizableRequest = {
    readonly label: string;
    readonly resizable: boolean;
};

export type EditorWindowAspectRatioRequest = {
    readonly label: string;
    readonly aspectRatio: number;
};

/** One editor's size in the logical units both sides of the seam speak. */
export type EditorSize = {
    readonly width: number;
    readonly height: number;
};

/** The rectangle Electron reports a window's frame and content at. */
export type EditorWindowBounds = {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
};

/**
 * The part of a stoppable Electron window event this module uses.
 *
 * `will-resize` and `close` are both stoppable, and stopping them is the whole
 * of what this module does with either.
 */
export type PreventableEditorEvent = {
    readonly preventDefault: () => void;
};

/** What the factory decides per window; everything else is fixed policy. */
export type EditorWindowOptions = {
    readonly title: string;
    readonly parent: BaseWindow | undefined;
    readonly alwaysOnTop: boolean;
};

/** The slice of `BaseWindow` this module touches, injectable for the specs. */
export type EditorWindow = {
    readonly getNativeWindowHandle: () => Buffer;
    readonly setContentSize: (width: number, height: number) => void;
    readonly getContentSize: () => number[];
    readonly getBounds: () => EditorWindowBounds;
    readonly getContentBounds: () => EditorWindowBounds;
    /**
     * Whether the user may drag this window's edges. Set after the editor is
     * open, because only the plugin knows whether its editor accepts a size the
     * host chose.
     */
    readonly setResizable: (resizable: boolean) => void;
    readonly setAspectRatio: (aspectRatio: number) => void;
    readonly show: () => void;
    readonly showInactive: () => void;
    readonly focus: () => void;
    readonly hide: () => void;
    readonly destroy: () => void;
    readonly isDestroyed: () => boolean;
    /**
     * One call signature per event, never a union of event names: `BaseWindow`
     * declares one overload per event, so a union parameter matches none of
     * them and the real window stops satisfying this slice.
     */
    readonly on: {
        (event: 'close', listener: (event: PreventableEditorEvent) => void): unknown;
        (event: 'closed', listener: () => void): unknown;
        (event: 'resize', listener: () => void): unknown;
        (event: 'resized', listener: () => void): unknown;
        (event: 'moved', listener: () => void): unknown;
        (
            event: 'will-resize',
            listener: (event: PreventableEditorEvent, newBounds: EditorWindowBounds) => void
        ): unknown;
    };
};

/**
 * Drives a plugin format's own event loop on this thread.
 *
 * The VST3 `IRunLoop` a Linux plugin registers its X11 handlers and timers with
 * is the host's to dispatch, and it must be dispatched on the thread that owns
 * the editor window — this one. It runs only while an editor is open, because
 * with none open there is nothing registered to dispatch.
 */
export type EditorRunLoopPump = {
    readonly start: () => void;
    readonly stop: () => void;
};

export type PluginWindowHostDeps = {
    readonly createWindow: (options: EditorWindowOptions) => EditorWindow;
    /** Why editors cannot embed on this desktop, or undefined when they can. */
    readonly editorEmbeddingRefusal: () => string | undefined;
    /** The live DAW window, re-read per create because it is replaced on a renderer crash. */
    readonly getParentWindow: () => BaseWindow | undefined;
    /**
     * The scale of the display an editor window is on. Answers for the DAW
     * window when given none, which is where an editor is about to open.
     */
    readonly getScaleFactor: (window?: EditorWindow) => number;
    /**
     * Subscribe to the displays changing under the open editors — a monitor
     * added, removed, or rescaled. A window dragged between displays reports
     * itself and does not come through here.
     */
    readonly watchDisplayChanges: (onChanged: () => void) => void;
    /**
     * Ask the plugin to take a size the host chose, and answer with what it
     * granted. Both formats let a plugin quantise or refuse a host-chosen size,
     * so the answer is what the window must end up at.
     */
    readonly requestEditorSize: (instanceId: string, width: number, height: number) => Promise<EditorSize>;
    /**
     * Tell an open editor the display scale it is now running at, and answer
     * with the size it takes at that scale.
     */
    readonly applyEditorScale: (instanceId: string, scaleFactor: number) => Promise<EditorSize>;
    /**
     * Reports an OS-level close to the addon, and resolves once the plugin has
     * left the window. Must only schedule on this thread, never block it: the
     * teardown it runs needs this thread free to carry the editor calls.
     */
    readonly notifyClosed: (instanceId: string, label: string) => Promise<void>;
    /** Absent where no hosted format needs a host-driven run loop. */
    readonly runLoopPump?: EditorRunLoopPump;
};

/** The callbacks `registerPluginWindowHost` hands the addon, plus JS-only teardown. */
export type PluginWindowHost = {
    readonly create: (request: CreateEditorWindowRequest) => CreateEditorWindowResponse;
    readonly exists: (label: string) => boolean;
    readonly setSize: (request: EditorWindowSizeRequest) => void;
    readonly setResizable: (request: EditorWindowResizableRequest) => void;
    readonly setAspectRatio: (request: EditorWindowAspectRatioRequest) => void;
    readonly showAndFocus: (label: string) => void;
    readonly destroy: (label: string) => void;
    readonly hide: (label: string) => void;
    readonly show: (label: string) => void;
    /**
     * Un-parent every live editor while its window still exists.
     *
     * The addon's nine callbacks do not include this: it is the shell's answer
     * to owner-destroy, which never raises a stoppable `close` on the children.
     * Each editor is bounded by `DETACH_DEADLINE_MS`, and they run together so
     * two open editors cannot stack that wait.
     */
    readonly detachOpenEditors: () => Promise<void>;
};

/** The DAW window the editors are parented to. */
export type OwnerWindow = {
    readonly on: (event: 'close', listener: (event: PreventableEditorEvent) => void) => unknown;
    readonly hide: () => void;
    readonly show?: () => void;
    readonly destroy: () => void;
    readonly isDestroyed: () => boolean;
};
