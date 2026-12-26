type WindowWithSaveFilePicker = Window & { showSaveFilePicker?: unknown };

/**
 * Whether this browser exposes the Save File picker that streaming export opens
 * before it renders or encodes any audio.
 */
export function hasBrowserSaveFilePicker(): boolean {
    const picker: unknown = (window as WindowWithSaveFilePicker).showSaveFilePicker;
    return typeof picker === 'function';
}
