export function canPickBrowserSampleFolder(): boolean {
    return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
}
