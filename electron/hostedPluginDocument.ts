import type { SenderFrameCarrier } from './router.js';

export type HostedFrame = {
    readonly processId: number;
    readonly frameToken: string;
};

type DocumentWindow = {
    readonly id: number;
    readonly isDestroyed: () => boolean;
    readonly webContents: { readonly mainFrame: HostedFrame };
};

export type HostedDocumentAdmission = {
    readonly windowId: string;
    readonly documentId: string;
    readonly isCurrent: () => boolean;
};

function documentOf(frame: Partial<HostedFrame> | null | undefined): string | undefined {
    if (frame?.processId === undefined || !frame.frameToken) {
        return undefined;
    }
    return `${frame.processId}:${frame.frameToken}`;
}

function currentDocument(window: DocumentWindow): string | undefined {
    try {
        return window.isDestroyed() ? undefined : documentOf(window.webContents.mainFrame);
    } catch {
        console.debug('[shell] hosted plugin main frame was unavailable');
        return undefined;
    }
}

/** Publish hosted command ownership on main-document commits, independently of other session generations. */
export function createHostedPluginDocument(publish: (windowId: string, documentId: string | null) => boolean) {
    let currentWindow: DocumentWindow | undefined;
    let committedDocument: string | undefined;

    return {
        beginWindow(window: DocumentWindow): void {
            currentWindow = window;
            committedDocument = undefined;
            publish(String(window.id), null);
        },

        commitDocument(window: DocumentWindow): void {
            if (window !== currentWindow) {
                return;
            }
            const documentId = currentDocument(window);
            if (documentId !== committedDocument && publish(String(window.id), documentId ?? null)) {
                committedDocument = documentId;
            }
        },

        endWindow(window: DocumentWindow): void {
            if (window === currentWindow) {
                currentWindow = undefined;
                committedDocument = undefined;
                publish(String(window.id), null);
            }
        },

        capture(event: SenderFrameCarrier): HostedDocumentAdmission | undefined {
            const window = currentWindow;
            const documentId = committedDocument;
            if (window === undefined || documentId === undefined) {
                return undefined;
            }
            const isCurrent = () =>
                window === currentWindow && documentId === committedDocument && documentId === currentDocument(window);
            try {
                if (
                    !isCurrent() ||
                    event.sender !== window.webContents ||
                    documentOf(event.senderFrame) !== documentId
                ) {
                    return undefined;
                }
            } catch {
                console.debug('[shell] hosted plugin sending frame was unavailable');
                return undefined;
            }
            return { windowId: String(window.id), documentId, isCurrent };
        },
    };
}
