import { type ReactElement, type ReactNode, useEffect, useState, useSyncExternalStore } from 'react';

import { PanelBottom } from 'lucide-react';
import { createPortal } from 'react-dom';

import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { Button } from '#/components/ui/button';
import { PortalContainerProvider } from '#/components/ui/portalContainer';

import { type DetachedPanelId } from '../../../models/DetachedPanel';
import { focusDetachedPanelWindow } from '../../../useCases/detachedPanels/focusDetachedPanelWindow';
import { ErrorBoundary } from '../../components/ErrorBoundary';
import { createDetachedWindowStore } from '../../helpers/detachedWindowSession';

type DetachedPanelWindowProps = {
    panelId: DetachedPanelId;
    title: string;
    headerActions?: ReactNode;
    onRedock: () => void;
    children: ReactNode;
};

function getServerSnapshot(): null {
    return null;
}

function DetachedPanelFrame({
    panelId,
    title,
    headerActions,
    onRedock,
    children,
}: DetachedPanelWindowProps): ReactElement {
    return (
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
        </>
    );
}

/**
 * Opens an independent OS child window via `window.open('about:blank', ...)`,
 * mirrors styles, portal container context, and global keyboard shortcuts into
 * it, and portals `children` into its body until redocked or closed.
 */
export function DetachedPanelWindow({
    panelId,
    title,
    headerActions,
    onRedock,
    children,
}: DetachedPanelWindowProps): ReactElement | null {
    const [store] = useState(() => createDetachedWindowStore(panelId, title, onRedock));
    const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, getServerSnapshot);

    useEffect(() => {
        store.setHandlers(onRedock, title);
    }, [store, onRedock, title]);

    if (snapshot === null) {
        return null;
    }

    return createPortal(
        <PortalContainerProvider value={snapshot.portalRoot}>
            <DetachedPanelFrame panelId={panelId} title={title} headerActions={headerActions} onRedock={onRedock}>
                {children}
            </DetachedPanelFrame>
        </PortalContainerProvider>,
        snapshot.mountNode
    );
}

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
export function DetachedPanelPlaceholder({ panelId, onRedock }: DetachedPanelPlaceholderProps): ReactElement {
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
}
