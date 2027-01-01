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
import { ownersInTeardown } from './pluginGui/ownersInTeardown.js';
import { DETACH_DEADLINE_MS } from './pluginGui/pluginWindowHost.js';
import { systemTimers, type Timers } from './timers.js';

import type { OwnerWindow } from './pluginGui/types.js';

/** Maximum wait for all editor children before an approved owner destroy proceeds. */
export const OWNER_EDITOR_DETACH_TIMEOUT_MS = DETACH_DEADLINE_MS;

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

export type {
    CreateEditorWindowRequest,
    CreateEditorWindowResponse,
    EditorSize,
    EditorWindow,
    EditorWindowAspectRatioRequest,
    EditorWindowBounds,
    EditorWindowOptions,
    EditorWindowResizableRequest,
    EditorWindowSizeRequest,
    EditorRunLoopPump,
    OwnerWindow,
    PluginWindowHost,
    PluginWindowHostDeps,
    PreventableEditorEvent,
} from './pluginGui/types.js';
export type { PluginWindowHostCallbacks, PluginWindowNative } from './pluginGui/registration.js';
export { createIntervalRunLoopPump } from './pluginGui/runLoop.js';
export { createPluginWindowHost } from './pluginGui/pluginWindowHost.js';
export { registerPluginWindowHost } from './pluginGui/registration.js';
