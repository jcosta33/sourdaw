export async function pickBrowserSampleFolder(): Promise<FileSystemDirectoryHandle | null> {
    if (!('showDirectoryPicker' in window)) {
        return null;
    }
    return window.showDirectoryPicker({ mode: 'read' });
}
