import { ownersInTeardown } from './ownersInTeardown.js';

import type {
    CreateEditorWindowRequest,
    CreateEditorWindowResponse,
    EditorSize,
    EditorWindow,
    EditorWindowAspectRatioRequest,
    EditorWindowBounds,
    EditorWindowResizableRequest,
    EditorWindowSizeRequest,
    PluginWindowHost,
    PluginWindowHostDeps,
    PreventableEditorEvent,
} from './types.js';

/**
 * The scale reported when the platform's own answer is unusable.
 *
 * One converts nothing, which is the only answer that cannot make an editor the
 * wrong size on a display nobody could measure.
 */
const UNSCALED = 1;

const usableScaleFactor = (reported: number): number =>
    Number.isFinite(reported) && reported > 0 ? reported : UNSCALED;

const failure = (error: string): CreateEditorWindowResponse => ({
    parented: false,
    scaleFactor: UNSCALED,
    error,
});

const sameSize = (one: EditorSize, other: EditorSize): boolean =>
    one.width === other.width && one.height === other.height;

const contentSizeOf = (window: EditorWindow): EditorSize => {
    const [width, height] = window.getContentSize();
    return { width: width ?? 0, height: height ?? 0 };
};

/**
 * The content size a window would hold at these outer bounds.
 *
 * A drag reports the frame, and the plugin speaks in content units. The chrome
 * between them is whatever the window reports right now, because a resize does
 * not change a window's title bar or borders.
 */
const contentSizeForBounds = (window: EditorWindow, bounds: EditorWindowBounds): EditorSize => {
    const frame = window.getBounds();
    const content = window.getContentBounds();
    return {
        width: Math.max(1, bounds.width - (frame.width - content.width)),
        height: Math.max(1, bounds.height - (frame.height - content.height)),
    };
};

/** One open editor window and what the host knows about the plugin behind it. */
type EditorRecord = {
    readonly window: EditorWindow;
    readonly instanceId: string;
    /**
     * The last size the plugin granted, which is every size this host applied.
     * A resize that matches it is this host's own `setContentSize` echoing back
     * as an event, and asking the plugin about it again never terminates.
     */
    granted: EditorSize | undefined;
    /**
     * The last size the plugin would not take, and what it took instead. Kept
     * so the next drag through that same shape lands on the plugin's answer
     * directly rather than bouncing off it.
     */
    refusal: { readonly requested: EditorSize; readonly granted: EditorSize } | undefined;
    /** The display scale the plugin has taken. */
    scale: number;
    negotiating: boolean;
    scaling: boolean;
    /** The size the window reached while the plugin was answering the last one. */
    queued: EditorSize | undefined;
    /**
     * Whether the user is holding an edge of this window right now.
     *
     * `will-resize` is the only event that means a frame drag, and it fires
     * only on the platforms that also report the drag's commit — so the flag is
     * set exactly where waiting for that commit is safe.
     */
    inGesture: boolean;
    /** The pending settle for a size change no commit is coming for. */
    settle: ReturnType<typeof setTimeout> | undefined;
    /**
     * Whether this editor is on its way out of its window.
     *
     * A window whose OS close was stopped stays in the registry until the
     * teardown returns, and keeps raising everything a window raises. The latch
     * is what stops those events becoming plugin calls: each would claim the
     * control gate the teardown is itself waiting on, behind a plugin that is
     * mid-`close_gui`.
     */
    closing: boolean;
};

/**
 * How long a window must hold still before its size counts as settled.
 *
 * A heuristic, and the only one available for a size change the platform sends
 * no commit for: a maximise, a keyboard snap, or — where there is no
 * `will-resize` to recognise a drag by — a drag whose pointer pauses this long,
 * which is negotiated mid-gesture. Long enough to sit out an ordinary drag,
 * short enough that the editor follows the window while the user is watching.
 */
const RESIZE_SETTLE_MS = 200;

/**
 * How long a window the OS asked to close is held open for the plugin in it.
 *
 * A heuristic rather than a sum. The teardown's hop back to this thread and the
 * engine's control claim are each bounded at two seconds, but the command-owned
 * store is reached by a plain mutex with no bound at all, so no arithmetic over
 * the parts yields a number. What this has to be is longer than any teardown a
 * plugin is going to finish, and short enough that a window the user has
 * already watched disappear does not keep the app waiting on it.
 *
 * Past it the window is destroyed regardless — an editor the user asked to
 * close and cannot is a worse failure than a teardown that missed its parent,
 * which is where every OS close stood before this.
 */
export const DETACH_DEADLINE_MS = 5_000;

/** One editor host's state: its seam deps, its registry, and its detach work in flight. */
type EditorHostContext = {
    readonly deps: PluginWindowHostDeps;
    readonly editors: Map<string, EditorRecord>;
    readonly detaches: Map<string, Promise<void>>;
};

// Keyed off the registry rather than off open/close calls, because the
// registry is the one place every arrival and departure passes through —
// including the OS close nobody asked for.
const trackEditorCount = (context: EditorHostContext): void => {
    if (context.editors.size === 0) {
        context.deps.runLoopPump?.stop();
        return;
    }
    context.deps.runLoopPump?.start();
};

const liveEditor = (context: EditorHostContext, label: string): EditorRecord | undefined => {
    const record = context.editors.get(label);
    return record !== undefined && !record.window.isDestroyed() ? record : undefined;
};

/**
 * The editor a call may still address.
 *
 * Live, and not already leaving. A window whose OS close was stopped is held
 * open only so its plugin can un-parent from it, and everything still
 * arriving at it in that time — a resize, a move, a display change, the DAW
 * restoring from minimise — is about an editor on its way out. Only
 * `destroy` looks past this, because the backend ending such a window early
 * is exactly what it is for.
 */
const openEditor = (context: EditorHostContext, label: string): EditorRecord | undefined => {
    const record = liveEditor(context, label);
    return record?.closing === false ? record : undefined;
};

/**
 * Put the size the plugin granted on the window, unless it is already there.
 *
 * Usually it is: the backend resizes the host window itself, mid-handshake,
 * through the same seam a plugin-initiated resize uses. This closes the case
 * where it did not — a plugin that granted a size without moving its own
 * window, and the drag the user is still holding.
 */
const applyGranted = (record: EditorRecord, requested: EditorSize, granted: EditorSize): void => {
    record.granted = granted;
    record.refusal = sameSize(requested, granted) ? undefined : { requested, granted };
    if (record.window.isDestroyed() || sameSize(contentSizeOf(record.window), granted)) {
        return;
    }
    record.window.setContentSize(granted.width, granted.height);
};

/**
 * Ask the plugin to take the size the window now has.
 *
 * Coalesced rather than queued: the answer costs a hop to the audio host's
 * worker and back, and a second gesture can commit inside that. Only the
 * newest size is worth asking about, because it is the one the window is at.
 *
 * The size already granted is discarded after the in-flight check, not
 * before it: a size arriving mid-answer has to reach `queued` either way,
 * or the answer's own follow-up negotiates a size the window has left.
 */
const negotiateSize = async (context: EditorHostContext, label: string, requested: EditorSize): Promise<void> => {
    const record = openEditor(context, label);
    if (record === undefined) {
        return;
    }
    if (record.negotiating) {
        record.queued = requested;
        return;
    }
    if (record.granted !== undefined && sameSize(record.granted, requested)) {
        return;
    }

    record.negotiating = true;
    try {
        const granted = await context.deps.requestEditorSize(record.instanceId, requested.width, requested.height);
        applyGranted(record, requested, granted);
    } catch (error) {
        // A plugin that refuses a host resize is not a shell failure: the
        // window keeps the size the user dragged it to, and the editor keeps
        // the size it had.
        console.warn(`[shell] plugin editor refused the resize: ${String(error)}`);
    } finally {
        record.negotiating = false;
        const queued = record.queued;
        record.queued = undefined;
        if (queued !== undefined) {
            void negotiateSize(context, label, queued);
        }
    }
};

/**
 * Tell an editor the scale of the display its window is on now.
 *
 * A no-op when it has not changed, which is what makes this safe to run on
 * every window move and on every display event. `record.scale` is the scale
 * the plugin has *taken*, written only once it answers: recording a scale
 * the editor refused would make that same guard swallow every later attempt
 * and leave the editor at the old density for the rest of its life.
 */
const followDisplayScale = async (context: EditorHostContext, label: string): Promise<void> => {
    const record = openEditor(context, label);
    if (record === undefined || record.scaling) {
        return;
    }
    const scale = usableScaleFactor(context.deps.getScaleFactor(record.window));
    if (scale === record.scale) {
        return;
    }

    record.scaling = true;
    try {
        const granted = await context.deps.applyEditorScale(record.instanceId, scale);
        record.scale = scale;
        applyGranted(record, granted, granted);
    } catch (error) {
        console.warn(`[shell] plugin editor refused the display scale: ${String(error)}`);
        return;
    } finally {
        record.scaling = false;
    }

    // The window may have reached another display while the plugin was
    // answering. Only after a scale it took: retrying a refusal here would
    // spin, and the next display event retries it anyway.
    if (usableScaleFactor(context.deps.getScaleFactor(record.window)) !== record.scale) {
        void followDisplayScale(context, label);
    }
};

/** Take the size the window has settled at to the plugin, now. */
const settleSize = (context: EditorHostContext, label: string): void => {
    const record = openEditor(context, label);
    if (record === undefined) {
        return;
    }
    clearTimeout(record.settle);
    record.settle = undefined;
    record.inGesture = false;
    void negotiateSize(context, label, contentSizeOf(record.window));
};

/**
 * Restart the pause that stands in for a commit that is not coming.
 *
 * Restarting is the whole point: a size change arriving before the pause
 * elapses replaces the pending one, so the plugin is asked about where the
 * window stopped rather than about somewhere it passed through.
 */
const scheduleSettle = (context: EditorHostContext, label: string): void => {
    const record = openEditor(context, label);
    if (record === undefined) {
        return;
    }
    clearTimeout(record.settle);
    record.settle = setTimeout(() => {
        settleSize(context, label);
    }, RESIZE_SETTLE_MS);
};

/**
 * Stop asking this editor's plugin anything.
 *
 * The latch has to outlive the settle it cancels. A window held open for its
 * teardown keeps raising everything a window raises, and each of those would
 * become a control-gate call against a plugin that is mid-`close_gui` —
 * behind the gate the teardown is itself waiting on.
 */
const stopAskingThePlugin = (record: EditorRecord | undefined): void => {
    if (record === undefined) {
        return;
    }
    record.closing = true;
    clearTimeout(record.settle);
    record.settle = undefined;
    record.inGesture = false;
};

/**
 * Tell the addon a window is ending, and log rather than throw when that
 * fails: neither close path can act on the failure, and both go on to end
 * the window anyway.
 */
const reportClosedWindow = async (context: EditorHostContext, instanceId: string, label: string): Promise<void> => {
    try {
        await context.deps.notifyClosed(instanceId, label);
    } catch (error) {
        console.error(`[shell] plugin window close reset failed: ${String(error)}`);
    }
};

/**
 * End a window the OS asked to close, once the plugin has left it.
 *
 * That order is the whole point of stopping the close, and it is the only
 * one either format is specified against: a view un-parents from a live
 * window or from nothing at all. `destroy` raises no second `close`, so the
 * window ends here and the `closed` bookkeeping still runs exactly once.
 */
const detachThenDestroy = async (
    context: EditorHostContext,
    window: EditorWindow,
    instanceId: string,
    label: string
): Promise<void> => {
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
        expiry = setTimeout(resolve, DETACH_DEADLINE_MS);
    });
    try {
        await Promise.race([reportClosedWindow(context, instanceId, label), deadline]);
    } finally {
        clearTimeout(expiry);
    }
    if (!window.isDestroyed()) {
        window.destroy();
    }
};

/**
 * Start the hide-then-un-parent-then-destroy sequence, or join it.
 *
 * Title-bar close, owner-destroy, and a second click during teardown all
 * land here so the plugin is asked once while the window is still alive.
 */
const beginDetach = (context: EditorHostContext, label: string): Promise<void> => {
    const inFlight = context.detaches.get(label);
    if (inFlight !== undefined) {
        return inFlight;
    }
    const record = context.editors.get(label);
    if (record === undefined || record.window.isDestroyed()) {
        return Promise.resolve();
    }
    stopAskingThePlugin(record);
    record.window.hide();
    const done = detachThenDestroy(context, record.window, record.instanceId, label).finally(() => {
        context.detaches.delete(label);
    });
    context.detaches.set(label, done);
    return done;
};

const detachOpenEditors = async (context: EditorHostContext): Promise<void> => {
    const labels = Array.from(context.editors.keys());
    await Promise.all(labels.map((label) => beginDetach(context, label)));
};

const watchEditorDisplayChanges = (context: EditorHostContext): void => {
    context.deps.watchDisplayChanges(() => {
        for (const label of context.editors.keys()) {
            void followDisplayScale(context, label);
        }
    });
};

const buildWindow = (context: EditorHostContext, title: string): { window: EditorWindow; parented: boolean } => {
    const parent = context.deps.getParentWindow();
    if (parent !== undefined) {
        try {
            return { window: context.deps.createWindow({ title, parent, alwaysOnTop: false }), parented: true };
        } catch (error) {
            // The platform refused the parent; an unparented editor with
            // the always-on-top fallback is the seam's defined state.
            console.warn(`[shell] platform refused the editor window parent: ${String(error)}`);
        }
    }
    return {
        window: context.deps.createWindow({ title, parent: undefined, alwaysOnTop: true }),
        parented: false,
    };
};

const wireEditorWindowEvents = (
    context: EditorHostContext,
    window: EditorWindow,
    request: CreateEditorWindowRequest
): void => {
    // Both close listeners are wired before the window is published, per the
    // seam contract: a window that exists with no close handling is a leak.
    // The addon's reset is idempotent and tolerates a close for a window
    // that was never published.

    window.on('close', (event: PreventableEditorEvent) => {
        // Stopped before anything else, on every close: letting the platform
        // destroy the window here is the un-parent against a dead parent
        // that both formats forbid, whether it is the first close or the
        // fifth. `beginDetach` is the latch: a second click joins the
        // in-flight teardown instead of starting another, and does not let
        // the platform destroy the window under the first.
        event.preventDefault();
        void beginDetach(context, request.label);
    });

    window.on('closed', () => {
        const record = context.editors.get(request.label);
        if (record?.window === window) {
            stopAskingThePlugin(record);
            context.editors.delete(request.label);
            trackEditorCount(context);
        }
        // Idempotent on the addon side, which is what makes it safe after a
        // stopped close already reported this window: the second report
        // finds no record and changes nothing.
        void reportClosedWindow(context, request.instanceId, request.label);
    });

    // A size the plugin already refused is refused again: the drag is
    // stopped where it stands and the window put at the plugin's answer,
    // instead of taking a shape the editor will not draw at and then
    // bouncing off it. Only a repeat can be caught here — the plugin's own
    // answer is asynchronous, and this event is not.
    window.on('will-resize', (event: PreventableEditorEvent, newBounds: EditorWindowBounds) => {
        const record = openEditor(context, request.label);
        if (record === undefined) {
            return;
        }
        // The one event that means the user is holding an edge, and it
        // arrives only on the platforms that also report the release. Every
        // other way a window changes size — maximise, zoom, a keyboard
        // snap, this host's own correction — reaches `resize` without it.
        record.inGesture = true;

        const refusal = record.refusal;
        if (refusal === undefined || !sameSize(refusal.requested, contentSizeForBounds(window, newBounds))) {
            return;
        }
        event.preventDefault();
        window.setContentSize(refusal.granted.width, refusal.granted.height);
    });

    // Nothing is asked of the plugin while the pointer is down: that drag
    // ends in a commit, and the commit is the trigger. A size change with
    // no drag behind it gets no commit — a maximise and a keyboard snap
    // report nothing but this — so the window holding still stands in for
    // one, and the same fallback is what a platform with no `will-resize`
    // at all runs on.
    window.on('resize', () => {
        if (context.editors.get(request.label)?.inGesture === true) {
            return;
        }
        scheduleSettle(context, request.label);
    });

    window.on('resized', () => {
        settleSize(context, request.label);
    });

    // A window dragged onto another monitor changes density without any
    // display changing, and the editor inside it has to be told.
    window.on('moved', () => {
        void followDisplayScale(context, request.label);
    });
};

const createEditorWindow = (
    context: EditorHostContext,
    request: CreateEditorWindowRequest
): CreateEditorWindowResponse => {
    const { deps, editors } = context;
    const refusal = deps.editorEmbeddingRefusal();
    if (refusal !== undefined) {
        return failure(refusal);
    }

    if (editors.has(request.label)) {
        return failure(`A window labelled ${request.label} already exists`);
    }

    const parent = deps.getParentWindow();
    if (parent !== undefined && ownersInTeardown.has(parent)) {
        return failure('The parent window is tearing down');
    }

    let built: { window: EditorWindow; parented: boolean };
    try {
        built = buildWindow(context, request.title);
    } catch (error) {
        return failure(String(error));
    }
    const { window, parented } = built;

    wireEditorWindowEvents(context, window, request);

    const scaleFactor = usableScaleFactor(deps.getScaleFactor());
    editors.set(request.label, {
        window,
        instanceId: request.instanceId,
        granted: undefined,
        refusal: undefined,
        scale: scaleFactor,
        negotiating: false,
        scaling: false,
        queued: undefined,
        inGesture: false,
        settle: undefined,
        closing: false,
    });
    trackEditorCount(context);

    try {
        return {
            handle: window.getNativeWindowHandle(),
            parented,
            scaleFactor,
        };
    } catch (error) {
        editors.delete(request.label);
        trackEditorCount(context);
        window.destroy();
        return failure(String(error));
    }
};

const withEditor = (context: EditorHostContext, label: string, operate: (window: EditorWindow) => void): void => {
    const record = openEditor(context, label);
    if (record !== undefined) {
        operate(record.window);
    }
};

// The addon asks this as "is this editor still open?", and the one
// window that must not answer yes is the one whose OS close is being
// torn down: hidden, unaddressable, and already reported. Answering
// "exists" there is what makes a reopen racing that teardown refuse
// "already open" for a window the user watched disappear.
const editorWindowExists = (context: EditorHostContext, label: string): boolean =>
    openEditor(context, label) !== undefined;

const setEditorWindowSize = (context: EditorHostContext, request: EditorWindowSizeRequest): void => {
    const record = openEditor(context, request.label);
    if (record === undefined) {
        return;
    }
    // Recorded before it is applied: every size that arrives here came
    // from the plugin, and the `resize` event it raises must not be put
    // back to the plugin as a host-driven one.
    record.granted = { width: request.width, height: request.height };
    // The plugin moving itself settles any argument about a size it
    // once refused. Keeping that refusal would veto the user dragging
    // to a size the plugin has since chosen for itself.
    record.refusal = undefined;
    record.window.setContentSize(request.width, request.height);
};

const setEditorWindowResizable = (context: EditorHostContext, request: EditorWindowResizableRequest): void => {
    withEditor(context, request.label, (window) => {
        window.setResizable(request.resizable);
    });
};

const setEditorWindowAspectRatio = (context: EditorHostContext, request: EditorWindowAspectRatioRequest): void => {
    withEditor(context, request.label, (window) => {
        const ratio = Number.isFinite(request.aspectRatio) && request.aspectRatio > 0 ? request.aspectRatio : 0;
        window.setAspectRatio(ratio);
    });
};

const showAndFocusEditorWindow = (context: EditorHostContext, label: string): void => {
    withEditor(context, label, (window) => {
        window.show();
        window.focus();
    });
};

const destroyEditorWindow = (context: EditorHostContext, label: string): void => {
    // Reaches past `openEditor` on purpose: the backend ending a window
    // whose stopped close is still being answered is the one call that
    // must land anyway.
    liveEditor(context, label)?.window.destroy();
};

const hideEditorWindow = (context: EditorHostContext, label: string): void => {
    withEditor(context, label, (window) => {
        window.hide();
    });
};

const showEditorWindow = (context: EditorHostContext, label: string): void => {
    withEditor(context, label, (window) => {
        // Focus-free on purpose: a shown plugin editor must not steal
        // focus, and `show_all_plugin_guis` re-focusing each editor in
        // iteration order would land focus arbitrarily.
        window.showInactive();
    });
};

const pluginWindowHostFrom = (context: EditorHostContext): PluginWindowHost => ({
    create: (request) => createEditorWindow(context, request),
    exists: (label) => editorWindowExists(context, label),
    setSize: (request) => setEditorWindowSize(context, request),
    setResizable: (request) => setEditorWindowResizable(context, request),
    setAspectRatio: (request) => setEditorWindowAspectRatio(context, request),
    showAndFocus: (label) => showAndFocusEditorWindow(context, label),
    destroy: (label) => destroyEditorWindow(context, label),
    hide: (label) => hideEditorWindow(context, label),
    show: (label) => showEditorWindow(context, label),
    detachOpenEditors: () => detachOpenEditors(context),
});

export const createPluginWindowHost = (deps: PluginWindowHostDeps): PluginWindowHost => {
    const context: EditorHostContext = {
        deps,
        editors: new Map<string, EditorRecord>(),
        detaches: new Map<string, Promise<void>>(),
    };
    watchEditorDisplayChanges(context);
    return pluginWindowHostFrom(context);
};
