/**
 * Native plugin editor windows for the Electron shell (packet T-4).
 *
 * The addon owns every decision about a plugin editor — whether it may open,
 * the CLAP lifecycle, the bookkeeping, the close/hide/show semantics. This
 * module only knows how to make a bare native window on this platform: it is
 * the JS half of the `PluginWindowHost` seam, registered as
 * threadsafe-function callbacks at startup.
 *
 * Two contracts from that seam are load-bearing here:
 *
 * - The editor window is *owned* by the DAW window when the platform allows
 *   it; `alwaysOnTop` is only the fallback that keeps an unparented editor
 *   reachable. Ownership is a destruction cascade as well as a z-order
 *   relationship, so no other window may ever become the parent.
 * - When the OS asks to end an editor window, the plugin is still parented into
 *   it, and both formats un-parent against a live parent: VST3 specifies
 *   `IPlugView::removed` against the window the view was attached to, and CLAP's
 *   `gui.destroy` releases the same parenting. So the close is stopped, the
 *   window is hidden in that same turn, the addon's teardown is awaited, and
 *   only then is the window destroyed for real. Hiding is what keeps the stop
 *   invisible: a hidden window is still a live parent — minimising the DAW hides
 *   every editor with its view attached — while a window left on screen for the
 *   teardown is a frozen editor, because the plugin call is carried back to this
 *   same thread. `destroy` raises no second close, so the shell's own close path
 *   — which already detached before it reached the window host — passes straight
 *   through, and so does the exit cascade. Parent `destroy()` is different: it
 *   ends children with CloseImmediately (`closed` and no `close`), so the
 *   owner must be intercepted and every editor detached before it is destroyed.
 * - That teardown must run *off* this event path. The notify call is an async
 *   napi method, so it only schedules work on the addon's executor; running it
 *   inline on the main thread is the documented deadlock with GUI-affine
 *   plugins. It is also why waiting for it means returning from the event
 *   first — which is exactly what stopping the close buys.
 * - A plugin editor's own event loop, where the format has one the host drives,
 *   belongs to the thread that owns the window. That is this thread, so the
 *   pump runs here, and only while an editor is open.
 * - A size is the plugin's to grant, never the shell's to impose. A window the
 *   user drags asks the plugin what it will run at and ends up at that answer;
 *   a window on a display of a different density tells the editor its new scale
 *   and takes the size that produced.
 * - That question is asked once per gesture, when the gesture ends. Answering it
 *   costs the audio host's control claim, held across a hop to this thread, and
 *   every audio block that lands inside a claim is bypassed — so a question per
 *   `resize` event would mute the instrument for the length of a drag. It is
 *   also asked at the only moment the answer cannot fight the user: correcting
 *   the size while the pointer is still down moves the window out from under
 *   the edge being dragged.
 *
 * The window registry lives here, in the `editors` map, and nowhere else: the
 * addon probes and addresses windows by label through the callbacks, so a
 * label answers the existence probe as gone from the moment the OS asks to end
 * its window — a reopen racing that teardown must not be refused — and is free
 * for a new window the moment the platform reports the old one closed.
 */
import { systemTimers, type Timers } from './timers.js';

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
     * The addon's eight callbacks do not include this: it is the shell's answer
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
const DETACH_DEADLINE_MS = 5_000;

/** Maximum wait for all editor children before an approved owner destroy proceeds. */
export const OWNER_EDITOR_DETACH_TIMEOUT_MS = DETACH_DEADLINE_MS;

export const createPluginWindowHost = (deps: PluginWindowHostDeps): PluginWindowHost => {
    const editors = new Map<string, EditorRecord>();

    // Keyed off the registry rather than off open/close calls, because the
    // registry is the one place every arrival and departure passes through —
    // including the OS close nobody asked for.
    const trackEditorCount = (): void => {
        if (editors.size === 0) {
            deps.runLoopPump?.stop();
            return;
        }
        deps.runLoopPump?.start();
    };

    const liveEditor = (label: string): EditorRecord | undefined => {
        const record = editors.get(label);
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
    const openEditor = (label: string): EditorRecord | undefined => {
        const record = liveEditor(label);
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
    const negotiateSize = async (label: string, requested: EditorSize): Promise<void> => {
        const record = openEditor(label);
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
            const granted = await deps.requestEditorSize(record.instanceId, requested.width, requested.height);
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
                void negotiateSize(label, queued);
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
    const followDisplayScale = async (label: string): Promise<void> => {
        const record = openEditor(label);
        if (record === undefined || record.scaling) {
            return;
        }
        const scale = usableScaleFactor(deps.getScaleFactor(record.window));
        if (scale === record.scale) {
            return;
        }

        record.scaling = true;
        try {
            const granted = await deps.applyEditorScale(record.instanceId, scale);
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
        if (usableScaleFactor(deps.getScaleFactor(record.window)) !== record.scale) {
            void followDisplayScale(label);
        }
    };

    /** Take the size the window has settled at to the plugin, now. */
    const settleSize = (label: string): void => {
        const record = openEditor(label);
        if (record === undefined) {
            return;
        }
        clearTimeout(record.settle);
        record.settle = undefined;
        record.inGesture = false;
        void negotiateSize(label, contentSizeOf(record.window));
    };

    /**
     * Restart the pause that stands in for a commit that is not coming.
     *
     * Restarting is the whole point: a size change arriving before the pause
     * elapses replaces the pending one, so the plugin is asked about where the
     * window stopped rather than about somewhere it passed through.
     */
    const scheduleSettle = (label: string): void => {
        const record = openEditor(label);
        if (record === undefined) {
            return;
        }
        clearTimeout(record.settle);
        record.settle = setTimeout(() => {
            settleSize(label);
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
    const reportClosedWindow = async (instanceId: string, label: string): Promise<void> => {
        try {
            await deps.notifyClosed(instanceId, label);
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
    const detachThenDestroy = async (window: EditorWindow, instanceId: string, label: string): Promise<void> => {
        let expiry: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<void>((resolve) => {
            expiry = setTimeout(resolve, DETACH_DEADLINE_MS);
        });
        try {
            await Promise.race([reportClosedWindow(instanceId, label), deadline]);
        } finally {
            clearTimeout(expiry);
        }
        if (!window.isDestroyed()) {
            window.destroy();
        }
    };

    const detaches = new Map<string, Promise<void>>();

    /**
     * Start the hide-then-un-parent-then-destroy sequence, or join it.
     *
     * Title-bar close, owner-destroy, and a second click during teardown all
     * land here so the plugin is asked once while the window is still alive.
     */
    const beginDetach = (label: string): Promise<void> => {
        const inFlight = detaches.get(label);
        if (inFlight !== undefined) {
            return inFlight;
        }
        const record = editors.get(label);
        if (record === undefined || record.window.isDestroyed()) {
            return Promise.resolve();
        }
        stopAskingThePlugin(record);
        record.window.hide();
        const done = detachThenDestroy(record.window, record.instanceId, label).finally(() => {
            detaches.delete(label);
        });
        detaches.set(label, done);
        return done;
    };

    const detachOpenEditors = async (): Promise<void> => {
        const labels = Array.from(editors.keys());
        await Promise.all(labels.map((label) => beginDetach(label)));
    };

    deps.watchDisplayChanges(() => {
        for (const label of editors.keys()) {
            void followDisplayScale(label);
        }
    });

    const buildWindow = (title: string): { window: EditorWindow; parented: boolean } => {
        const parent = deps.getParentWindow();
        if (parent !== undefined) {
            try {
                return { window: deps.createWindow({ title, parent, alwaysOnTop: false }), parented: true };
            } catch (error) {
                // The platform refused the parent; an unparented editor with
                // the always-on-top fallback is the seam's defined state.
                console.warn(`[shell] platform refused the editor window parent: ${String(error)}`);
            }
        }
        return { window: deps.createWindow({ title, parent: undefined, alwaysOnTop: true }), parented: false };
    };

    const create = (request: CreateEditorWindowRequest): CreateEditorWindowResponse => {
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
            built = buildWindow(request.title);
        } catch (error) {
            return failure(String(error));
        }
        const { window, parented } = built;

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
            void beginDetach(request.label);
        });

        window.on('closed', () => {
            const record = editors.get(request.label);
            if (record?.window === window) {
                stopAskingThePlugin(record);
                editors.delete(request.label);
                trackEditorCount();
            }
            // Idempotent on the addon side, which is what makes it safe after a
            // stopped close already reported this window: the second report
            // finds no record and changes nothing.
            void reportClosedWindow(request.instanceId, request.label);
        });

        // A size the plugin already refused is refused again: the drag is
        // stopped where it stands and the window put at the plugin's answer,
        // instead of taking a shape the editor will not draw at and then
        // bouncing off it. Only a repeat can be caught here — the plugin's own
        // answer is asynchronous, and this event is not.
        window.on('will-resize', (event: PreventableEditorEvent, newBounds: EditorWindowBounds) => {
            const record = openEditor(request.label);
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
            if (editors.get(request.label)?.inGesture === true) {
                return;
            }
            scheduleSettle(request.label);
        });

        window.on('resized', () => {
            settleSize(request.label);
        });

        // A window dragged onto another monitor changes density without any
        // display changing, and the editor inside it has to be told.
        window.on('moved', () => {
            void followDisplayScale(request.label);
        });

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
        trackEditorCount();

        try {
            return {
                handle: window.getNativeWindowHandle(),
                parented,
                scaleFactor,
            };
        } catch (error) {
            editors.delete(request.label);
            trackEditorCount();
            window.destroy();
            return failure(String(error));
        }
    };

    const withEditor = (label: string, operate: (window: EditorWindow) => void): void => {
        const record = openEditor(label);
        if (record !== undefined) {
            operate(record.window);
        }
    };

    return {
        create,
        // The addon asks this as "is this editor still open?", and the one
        // window that must not answer yes is the one whose OS close is being
        // torn down: hidden, unaddressable, and already reported. Answering
        // "exists" there is what makes a reopen racing that teardown refuse
        // "already open" for a window the user watched disappear.
        exists: (label) => openEditor(label) !== undefined,
        setSize: (request) => {
            const record = openEditor(request.label);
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
        },
        setResizable: (request) => {
            withEditor(request.label, (window) => {
                window.setResizable(request.resizable);
            });
        },
        setAspectRatio: (request) => {
            withEditor(request.label, (window) => {
                const ratio = Number.isFinite(request.aspectRatio) && request.aspectRatio > 0 ? request.aspectRatio : 0;
                window.setAspectRatio(ratio);
            });
        },
        showAndFocus: (label) => {
            withEditor(label, (window) => {
                window.show();
                window.focus();
            });
        },
        destroy: (label) => {
            // Reaches past `openEditor` on purpose: the backend ending a window
            // whose stopped close is still being answered is the one call that
            // must land anyway.
            liveEditor(label)?.window.destroy();
        },
        hide: (label) => {
            withEditor(label, (window) => {
                window.hide();
            });
        },
        show: (label) => {
            withEditor(label, (window) => {
                // Focus-free on purpose: a shown plugin editor must not steal
                // focus, and `show_all_plugin_guis` re-focusing each editor in
                // iteration order would land focus arbitrarily.
                window.showInactive();
            });
        },
        detachOpenEditors,
    };
};

/**
 * Stop the DAW window's close, detach every open editor against a live parent,
 * then destroy the owner.
 *
 * `destroy()` on the owner is CloseImmediately for children — no stoppable
 * `close` — so crash recovery and any other owner-destroy call this returned
 * function rather than `owner.destroy()` directly. Quit does not: `app.exit()`
 * already waited out `SHUTDOWN_DEADLINE_MS` and destroys windows without
 * raising `close`, so this intercept never stacks a second detach wait on the
 * exit cascade.
 */
/**
 * Owners whose detach-then-destroy is in flight.
 *
 * `create` refuses to parent a new editor to one of these: `detachOpenEditors`
 * snapshots labels once, so a late child would miss the drain and then take
 * CloseImmediately from `owner.destroy()`. Crash recovery parents to the
 * replacement window instead, which is not in this set.
 */
const ownersInTeardown = new WeakSet<object>();

export type OwnerTeardownOptions = {
    readonly timers?: Timers;
    readonly detachTimeoutMs?: number;
};

const waitForOwnerEditorDetach = async (
    detachOpenEditors: () => Promise<void>,
    { timers = systemTimers, detachTimeoutMs = OWNER_EDITOR_DETACH_TIMEOUT_MS }: OwnerTeardownOptions
): Promise<void> => {
    let detach: Promise<void>;
    try {
        detach = Promise.resolve(detachOpenEditors());
    } catch (error) {
        detach = Promise.reject(error);
    }
    const handledDetach = detach.catch(() => undefined);
    let deadline: ReturnType<Timers['setTimer']> | undefined;
    const expiry = new Promise<void>((resolve) => {
        deadline = timers.setTimer(resolve, detachTimeoutMs);
    });
    try {
        await Promise.race([handledDetach, expiry]);
    } finally {
        deadline?.cancel();
    }
};

export const interceptOwnerWindowTeardown = (
    owner: OwnerWindow,
    detachOpenEditors: () => Promise<void>,
    shouldProceed: () => boolean = () => true,
    onCancelled?: () => void,
    onDestroying?: () => void,
    shouldInterceptClose: () => boolean = shouldProceed,
    options: OwnerTeardownOptions = {}
): { readonly destroyAfterEditorsDetach: (force?: boolean) => Promise<boolean> } => {
    let inFlight: Promise<boolean> | undefined;
    let forceDestroy = false;

    const destroyAfterEditorsDetach = (force = false): Promise<boolean> => {
        if (force) {
            forceDestroy = true;
        }
        if (inFlight !== undefined) {
            return inFlight;
        }
        ownersInTeardown.add(owner);
        inFlight = (async () => {
            let destroyed = false;
            try {
                owner.hide();
                await waitForOwnerEditorDetach(detachOpenEditors, options);
                // A dirty/revision projection can arrive while a plugin editor
                // drains. The original close approval is no longer authority
                // to destroy this renderer session.
                if (!forceDestroy && !shouldProceed()) {
                    owner.show?.();
                    onCancelled?.();
                    return false;
                }
                if (!owner.isDestroyed()) {
                    onDestroying?.();
                    owner.destroy();
                    destroyed = true;
                }
                return true;
            } finally {
                if (!destroyed) {
                    ownersInTeardown.delete(owner);
                    inFlight = undefined;
                }
            }
        })();
        return inFlight;
    };

    owner.on('close', (event) => {
        if (!shouldInterceptClose()) {
            return;
        }
        event.preventDefault();
        void destroyAfterEditorsDetach();
    });

    return { destroyAfterEditorsDetach };
};

/** The addon's `PluginWindowHostCallbacks`: the shell's window callbacks, by name. */
export type PluginWindowHostCallbacks = {
    readonly createEditorWindow: PluginWindowHost['create'];
    readonly editorWindowExists: PluginWindowHost['exists'];
    readonly setEditorWindowSize: PluginWindowHost['setSize'];
    readonly setEditorWindowResizable: PluginWindowHost['setResizable'];
    readonly setEditorWindowAspectRatio: PluginWindowHost['setAspectRatio'];
    readonly showAndFocusEditorWindow: PluginWindowHost['showAndFocus'];
    readonly destroyEditorWindow: PluginWindowHost['destroy'];
    readonly hideEditorWindow: PluginWindowHost['hide'];
    readonly showEditorWindow: PluginWindowHost['show'];
};

/** The addon methods this module drives; a stale addon may lack them. */
export type PluginWindowNative = {
    readonly registerPluginWindowHost: (callbacks: PluginWindowHostCallbacks) => void;
    /** Async on the addon side; typed loosely because the router-facing addon type is untyped. */
    readonly notifyPluginWindowClosed: (instanceId: string, label: string) => unknown;
    /** Both async on the addon side, and both answer the size the plugin granted. */
    readonly resizePluginGui: (instanceId: string, width: number, height: number) => unknown;
    readonly applyPluginGuiScale: (instanceId: string, scaleFactor: number) => unknown;
    /** One pass over every open editor's run loop. Returns how many callbacks ran. */
    readonly servicePluginEditorRunLoops: () => number;
};

/**
 * How often the run loop is pumped while an editor is open.
 *
 * A plugin's X11 handlers and timers are dispatched from here, so this is the
 * granularity of its own animation and input handling; a frame at 60 Hz is what
 * the plugin would get from a native host's loop.
 */
const RUN_LOOP_INTERVAL_MS = 16;

/**
 * Whether this platform's hosted formats need the host to drive their run loop.
 *
 * VST3 defines `IRunLoop` for Linux alone; every other platform's plugins are
 * dispatched by the OS toolkit the shell already runs.
 */
const needsEditorRunLoopPump = (): boolean => process.platform === 'linux';

/** An idempotent interval pump: repeated starts keep the one timer. */
export const createIntervalRunLoopPump = (
    service: () => void,
    interval: number = RUN_LOOP_INTERVAL_MS
): EditorRunLoopPump => {
    let timer: ReturnType<typeof setInterval> | undefined;
    return {
        start: () => {
            timer ??= setInterval(service, interval);
        },
        stop: () => {
            if (timer === undefined) {
                return;
            }
            clearInterval(timer);
            timer = undefined;
        },
    };
};

/**
 * Whether a loaded addon carries this seam.
 *
 * A predicate rather than a `Partial<PluginWindowNative>` parameter, and the
 * same shape `native.ts` uses to validate the addon it loaded. The caller
 * passes the live `NativeHost`, whose only declared members are `shutdown` and
 * an index signature of positional `NativeCommand`s — nothing that structurally
 * matches these two typed signatures, so a `Partial` parameter cannot accept it
 * and the assignability error it raises is real rather than pedantic. Narrowing
 * here states what is actually true: the members are checked at runtime,
 * because whether the compiled addon has them is a property of the binary on
 * disk and of nothing the compiler can see.
 */
const hasPluginWindowHost = (native: object): native is PluginWindowNative =>
    typeof Reflect.get(native, 'registerPluginWindowHost') === 'function' &&
    typeof Reflect.get(native, 'notifyPluginWindowClosed') === 'function' &&
    typeof Reflect.get(native, 'servicePluginEditorRunLoops') === 'function' &&
    typeof Reflect.get(native, 'resizePluginGui') === 'function' &&
    typeof Reflect.get(native, 'applyPluginGuiScale') === 'function';

/**
 * The size in the addon's answer, checked rather than trusted: it crosses a
 * JSON boundary, and a window sized from a malformed one is a window the user
 * cannot use.
 */
const editorSizeFrom = async (answer: unknown): Promise<EditorSize> => {
    const resolved: unknown = await Promise.resolve(answer);
    if (typeof resolved !== 'object' || resolved === null) {
        throw new Error(`the plugin answered with no editor size: ${String(resolved)}`);
    }
    const width = Number(Reflect.get(resolved, 'width'));
    const height = Number(Reflect.get(resolved, 'height'));
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
        throw new Error(`the plugin answered with no usable editor size: ${JSON.stringify(resolved)}`);
    }
    return { width, height };
};

/**
 * Register the shell's window callbacks with the addon.
 *
 * Survives an addon built before this packet — the rest of the native surface
 * works and plugin editors keep refusing to open, exactly the pre-T-4 state —
 * rather than turning a stale binary into a startup crash.
 */
export const registerPluginWindowHost = (
    native: object,
    deps: Omit<PluginWindowHostDeps, 'notifyClosed' | 'runLoopPump' | 'requestEditorSize' | 'applyEditorScale'>
): PluginWindowHost | undefined => {
    if (!hasPluginWindowHost(native)) {
        console.error(
            '[shell] the native addon predates the plugin window host; plugin editors are unavailable until it is rebuilt'
        );
        return undefined;
    }
    const {
        registerPluginWindowHost: register,
        notifyPluginWindowClosed: notifyClosed,
        servicePluginEditorRunLoops: serviceRunLoops,
        resizePluginGui: resizeGui,
        applyPluginGuiScale: applyScale,
    } = native;

    let runLoopPump: EditorRunLoopPump | undefined;
    if (needsEditorRunLoopPump()) {
        runLoopPump = createIntervalRunLoopPump(() => {
            serviceRunLoops.call(native);
        });
    }

    const host = createPluginWindowHost({
        ...deps,
        runLoopPump,
        requestEditorSize: (instanceId, width, height) =>
            editorSizeFrom(resizeGui.call(native, instanceId, width, height)),
        applyEditorScale: (instanceId, scaleFactor) => editorSizeFrom(applyScale.call(native, instanceId, scaleFactor)),
        notifyClosed: async (instanceId, label) => {
            // The napi method is async, so the call itself only schedules the
            // reset on the addon's executor; awaiting it is how the caller knows
            // the plugin is out of the window.
            await Promise.resolve(notifyClosed.call(native, instanceId, label));
        },
    });
    register.call(native, {
        createEditorWindow: host.create,
        editorWindowExists: host.exists,
        setEditorWindowSize: host.setSize,
        setEditorWindowResizable: host.setResizable,
        setEditorWindowAspectRatio: host.setAspectRatio,
        showAndFocusEditorWindow: host.showAndFocus,
        destroyEditorWindow: host.destroy,
        hideEditorWindow: host.hide,
        showEditorWindow: host.show,
    });
    return host;
};
