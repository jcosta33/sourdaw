import type { EditorSize, EditorWindow, PluginWindowHostDeps } from './types.js';

/**
 * The scale reported when the platform's own answer is unusable.
 *
 * One converts nothing, which is the only answer that cannot make an editor the
 * wrong size on a display nobody could measure.
 */
export const UNSCALED = 1;

export const usableScaleFactor = (reported: number): number =>
    Number.isFinite(reported) && reported > 0 ? reported : UNSCALED;

export const sameSize = (one: EditorSize, other: EditorSize): boolean =>
    one.width === other.width && one.height === other.height;

/** One open editor window and what the host knows about the plugin behind it. */
export type EditorRecord = {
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

/** One editor host's state: its seam deps, its registry, and its detach work in flight. */
export type EditorHostContext = {
    readonly deps: PluginWindowHostDeps;
    readonly editors: Map<string, EditorRecord>;
    readonly detaches: Map<string, Promise<void>>;
};

export const liveEditor = (context: EditorHostContext, label: string): EditorRecord | undefined => {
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
export const openEditor = (context: EditorHostContext, label: string): EditorRecord | undefined => {
    const record = liveEditor(context, label);
    return record?.closing === false ? record : undefined;
};
