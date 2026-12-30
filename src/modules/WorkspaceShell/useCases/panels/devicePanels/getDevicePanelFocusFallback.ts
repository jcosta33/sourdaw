/** Where a closing device panel leaves focus when its opener is gone. */
export function getDevicePanelFocusFallback(): HTMLElement | null {
    return document.getElementById('main-content');
}
