/** The desktop window's visible state, for the renderer's shared display gate. */

export type WindowVisibilityTarget = {
    readonly isMinimized: () => boolean;
    readonly isVisible: () => boolean;
};

export type WindowVisibilityEvents = {
    on(event: 'show', listener: () => void): unknown;
    on(event: 'hide', listener: () => void): unknown;
    on(event: 'minimize', listener: () => void): unknown;
    on(event: 'restore', listener: () => void): unknown;
};

/** True while the window is minimised or not visible to the user. */
export function windowIsHidden(window: WindowVisibilityTarget): boolean {
    return window.isMinimized() || !window.isVisible();
}

/** Report the window's hidden state on every show, hide, minimise and restore transition. */
export function reportWindowVisibility(
    window: WindowVisibilityTarget & WindowVisibilityEvents,
    report: (hidden: boolean) => void
): void {
    const listener = (): void => report(windowIsHidden(window));
    window.on('show', listener);
    window.on('hide', listener);
    window.on('minimize', listener);
    window.on('restore', listener);
}
