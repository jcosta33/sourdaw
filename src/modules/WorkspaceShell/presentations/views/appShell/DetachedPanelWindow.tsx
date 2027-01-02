import { type ReactElement, type ReactNode, useEffect, useRef, useState } from 'react';

import { PanelBottom } from 'lucide-react';
import { createPortal } from 'react-dom';

import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { Button } from '#/components/ui/button';
import { attachGlobalKeyboardShortcuts } from '#/modules/CommandInterface/presentations/views';

import { type DetachedPanelId, detachedPanelFrameName } from '../../../models/DetachedPanel';
import { closeDetachedPanelWindow } from '../../../useCases/detachedPanels/closeDetachedPanelWindow';
import { focusDetachedPanelWindow } from '../../../useCases/detachedPanels/focusDetachedPanelWindow';
import { setDetachedPanelWindowTitle } from '../../../useCases/detachedPanels/setDetachedPanelWindowTitle';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import { syncDetachedWindowStyles } from '../../helpers/syncDetachedWindowStyles';

type DetachedPanelWindowProps = {
    panelId: DetachedPanelId;
    title: string;
    headerActions?: ReactNode;
    onRedock: () => void;
    children: ReactNode;
};

/**
 * Opens an independent OS child window via `window.open('about:blank', ...)`,
 * mirrors styles and global keyboard shortcuts into it, and portals `children`
 * into its body until redocked or closed.
 */
export const DetachedPanelWindow = ({
    panelId,
    title,
    headerActions,
    onRedock,
    children,
}: DetachedPanelWindowProps): ReactElement | null => {
    const [mountNode, setMountNode] = useState<HTMLDivElement | null>(null);
    const childWindowRef = useRef<Window | null>(null);
    const onRedockRef = useRef(onRedock);
    const titleRef = useRef(title);

    useEffect(() => {
        onRedockRef.current = onRedock;
        titleRef.current = title;
    });

    useEffect(() => {
        const childWin = window.open('about:blank', detachedPanelFrameName(panelId), 'popup=yes');
        if (childWin === null) {
            onRedockRef.current();
            return;
        }
        childWindowRef.current = childWin;
        childWin.document.title = titleRef.current;
        void setDetachedPanelWindowTitle(panelId, titleRef.current);

        const disposeStyles = syncDetachedWindowStyles(document, childWin.document);
        childWin.document.body.replaceChildren();
        const container = childWin.document.createElement('div');
        container.className = 'flex h-screen w-screen flex-col overflow-hidden bg-surface-app text-foreground';
        container.setAttribute('data-detached-panel', panelId);
        childWin.document.body.appendChild(container);

        const detachShortcuts = attachGlobalKeyboardShortcuts(childWin);

        let closedNotified = false;
        let unmounting = false;
        const handleClosed = (): void => {
            if (closedNotified || unmounting) {
                return;
            }
            closedNotified = true;
            onRedockRef.current();
        };
        childWin.addEventListener('beforeunload', handleClosed);
        childWin.addEventListener('unload', handleClosed);

        const closeChildWindow = (): void => {
            if (!childWin.closed) {
                childWin.close();
            }
        };
        window.addEventListener('beforeunload', closeChildWindow);

        setMountNode(container);

        return () => {
            unmounting = true;
            setMountNode(null);
            childWindowRef.current = null;
            childWin.removeEventListener('beforeunload', handleClosed);
            childWin.removeEventListener('unload', handleClosed);
            window.removeEventListener('beforeunload', closeChildWindow);
            detachShortcuts();
            disposeStyles();
            if (!childWin.closed) {
                childWin.close();
            }
            void closeDetachedPanelWindow(panelId);
        };
    }, [panelId]);

    useEffect(() => {
        const childWin = childWindowRef.current;
        if (childWin === null || childWin.closed) {
            return;
        }
        childWin.document.title = title;
        void setDetachedPanelWindowTitle(panelId, title);
    }, [panelId, title]);

    if (mountNode === null) {
        return null;
    }

    return createPortal(
        <>
            <DawHeaderBand
                compact
                tone="strong"
                title={title}
                titleClassName="truncate font-medium"
                className="flex items-center justify-between gap-2"
                actions={
                    <div className="flex shrink-0 items-center gap-1.5">
                        {headerActions === undefined ? null : headerActions}
                        <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            aria-label={`Return ${title} to main window`}
                            data-testid={`redock-panel-${panelId}`}
                            onClick={onRedock}
                        >
                            <PanelBottom className="size-3.5" aria-hidden="true" />
                            <span>Return to Main Window</span>
                        </Button>
                    </div>
                }
            />
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                <ErrorBoundary variant="inline">{children}</ErrorBoundary>
            </div>
        </>,
        mountNode
    );
};

const PANEL_LABELS: Record<DetachedPanelId, string> = {
    mixer: 'Mixer',
    editor: 'Editor',
    device: 'Device',
};

type DetachedPanelPlaceholderProps = {
    panelId: DetachedPanelId;
    onRedock: () => void;
};

/** Dock placeholder shown when Mixer or Editor is currently open in a separate window. */
export const DetachedPanelPlaceholder = ({ panelId, onRedock }: DetachedPanelPlaceholderProps): ReactElement => {
    const panelLabel = PANEL_LABELS[panelId];
    return (
        <div
            data-testid={`detached-panel-placeholder-${panelId}`}
            className="flex h-full w-full flex-col items-center justify-center gap-3 bg-surface-panel p-4 text-center"
        >
            <p className="text-xs text-text-secondary">{panelLabel} is open in a separate window</p>
            <div className="flex items-center gap-2">
                <Button
                    type="button"
                    variant="default"
                    size="sm"
                    onClick={() => {
                        void focusDetachedPanelWindow(panelId);
                    }}
                >
                    Focus Window
                </Button>
                <Button type="button" variant="ghost" size="sm" onClick={onRedock}>
                    Return to Main Window
                </Button>
            </div>
        </div>
    );
};
