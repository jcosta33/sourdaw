import { type LibraryPreview } from './libraryPreviewTypes';

export function beginLibraryRequest(
    preview: LibraryPreview,
    requestId: number,
    requestIdRef: { current: number },
    setLoadingSyncId: (id: string | null) => void
): ReturnType<LibraryPreview['begin']> {
    const request = preview.begin();
    if (!request) {
        return null;
    }
    request.signal.addEventListener(
        'abort',
        () => {
            if (requestIdRef.current === requestId) {
                requestIdRef.current++;
                setLoadingSyncId(null);
            }
        },
        { once: true }
    );
    return request;
}

export function stopLibraryRequest(
    preview: LibraryPreview,
    requestIdRef: { current: number },
    setLoadingSyncId: (id: string | null) => void
): void {
    requestIdRef.current++;
    setLoadingSyncId(null);
    preview.stop();
}
