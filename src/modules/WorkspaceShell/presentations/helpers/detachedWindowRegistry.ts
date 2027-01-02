import { getFocusedAppActiveElement, registerDetachedAppWindow } from '#/utils/UI/appWindowRegistry';

export { getFocusedAppActiveElement };

/** Register an open detached child window and return its unregister callback. */
export function registerDetachedWindow(win: Window): () => void {
    return registerDetachedAppWindow(win);
}
