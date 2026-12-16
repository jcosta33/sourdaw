import { canPickBrowserSampleFolder } from './canPickBrowserSampleFolder';

export async function pickBrowserSampleFolder(): Promise<FileSystemDirectoryHandle | null> {
    if (!canPickBrowserSampleFolder()) {
        return null;
    }
    return window.showDirectoryPicker({ mode: 'read' });
}
