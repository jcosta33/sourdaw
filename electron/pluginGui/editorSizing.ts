import { openEditor, sameSize, usableScaleFactor, type EditorHostContext, type EditorRecord } from './editorState.js';

import type { EditorSize, EditorWindow, EditorWindowBounds } from './types.js';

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
export const contentSizeForBounds = (window: EditorWindow, bounds: EditorWindowBounds): EditorSize => {
    const frame = window.getBounds();
    const content = window.getContentBounds();
    return {
        width: Math.max(1, bounds.width - (frame.width - content.width)),
        height: Math.max(1, bounds.height - (frame.height - content.height)),
    };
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
export const followDisplayScale = async (context: EditorHostContext, label: string): Promise<void> => {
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
export const settleSize = (context: EditorHostContext, label: string): void => {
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
export const scheduleSettle = (context: EditorHostContext, label: string): void => {
    const record = openEditor(context, label);
    if (record === undefined) {
        return;
    }
    clearTimeout(record.settle);
    record.settle = setTimeout(() => {
        settleSize(context, label);
    }, RESIZE_SETTLE_MS);
};

export const watchEditorDisplayChanges = (context: EditorHostContext): void => {
    context.deps.watchDisplayChanges(() => {
        for (const label of context.editors.keys()) {
            void followDisplayScale(context, label);
        }
    });
};
