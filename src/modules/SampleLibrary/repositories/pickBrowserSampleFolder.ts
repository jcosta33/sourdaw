export function canPickBrowserSampleFolder(): boolean {
    return typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function';
}

export async function pickBrowserSampleFolder(): Promise<FileSystemDirectoryHandle | null> {
    if (!canPickBrowserSampleFolder()) {
        return null;
    }
    return window.showDirectoryPicker({ mode: 'read' });
}
