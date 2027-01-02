import { type ComponentProps, type ReactElement, type ReactNode, type RefObject } from 'react';

import { ExternalLink, GripHorizontal, X } from 'lucide-react';

import { DevicePanelHeaderProvider } from '#/components/daw/DevicePanelHeader';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { DragResizeHandle } from '#/components/ui/DragResizeHandle';
import { cn } from '#/utils/Styles/cn';

import { type TitleMovement } from './DeviceTitleRow';

export type FloatingPanelSize = { width: number; height: number };

// A device window is one flat sheet, so its handles draw only while they are pointed at, held or focused. They
// lie over the body and the title row, on the window's edge, which clips, so their focus ring is inside. Forced
// colours paint transparent borders, so there a handle has none until pointed at or dragged.
// It changes without a transition: Chromium paints a border in transition in the text colour and leaves it there.
const FLAT_SHEET_HANDLE =
    'z-20 border-transparent bg-transparent after:opacity-0 hover:border-border-hairline hover:after:opacity-100 active:border-border-hairline active:after:opacity-100 focus-visible:border-border-hairline focus-visible:bg-surface-raised focus-visible:ring-inset focus-visible:after:opacity-100 forced-colors:border-none forced-colors:transition-none forced-colors:hover:border-solid forced-colors:active:border-solid forced-colors:hover:border-[CanvasText] forced-colors:active:border-[CanvasText]';

// Below 1200 by 656 a device body scrolls, and leaves room for the 5px handles that lie over its edges. At the
// bottom its scrollbar clears them whole. At the right a scrollbar's outer 2px lie under them, so that content can
// end on the window's inner edge: 1px of border, 3px of room, 11px of scrollbar and 1px of padding make 16px.
// The queries read inside the window's 1px border, hence 2px less.
const DEVICE_BODY_SCROLLBAR_ROOM =
    '@max-[1198px]/device-window:mr-[3px] @max-[1198px]/device-window:mb-[5px] [@container_device-window_(height<654px)]:mr-[3px] [@container_device-window_(height<654px)]:mb-[5px]';
// At that size and up the body runs to the edge, as a panel that fits should. A panel that scrolls there leaves
// the 3px itself, through `device-window-scroller`, which reads what is still to be left.
const DEVICE_BODY_SCROLL_ROOM_LEFT =
    '[--device-window-scroll-room:3px] @max-[1198px]/device-window:[--device-window-scroll-room:0px] [@container_device-window_(height<654px)]:[--device-window-scroll-room:0px]';

export function DevicePanelResizeHandles({
    label,
    area,
    bounds,
    minSize,
    widthHandleRef,
    heightHandleRef,
    resize,
    onCapturedResizeStart,
    flatSheet,
}: {
    label: string;
    area: FloatingPanelSize;
    bounds: FloatingPanelSize & { left: number; top: number };
    minSize: FloatingPanelSize;
    widthHandleRef: RefObject<HTMLDivElement | null>;
    heightHandleRef: RefObject<HTMLDivElement | null>;
    resize: (axis: keyof FloatingPanelSize, delta: number) => void;
    onCapturedResizeStart: (finish: () => void) => () => void;
    flatSheet: boolean;
}): ReactElement {
    return (
        <>
            <DragResizeHandle
                ref={widthHandleRef}
                side="right"
                className={cn('absolute inset-y-8 right-0 touch-none', flatSheet && FLAT_SHEET_HANDLE)}
                aria-label={`Resize ${label} width`}
                aria-valuemin={Math.min(minSize.width, area.width - bounds.left)}
                aria-valuenow={bounds.width}
                aria-valuemax={area.width - bounds.left}
                onResize={(delta) => resize('width', delta)}
                onCapturedResizeStart={onCapturedResizeStart}
            />
            <DragResizeHandle
                ref={heightHandleRef}
                side="bottom"
                className={cn('touch-none', flatSheet && ['absolute inset-x-0 bottom-0', FLAT_SHEET_HANDLE])}
                aria-label={`Resize ${label} height`}
                aria-valuemin={Math.min(minSize.height, area.height - bounds.top)}
                aria-valuenow={bounds.height}
                aria-valuemax={area.height - bounds.top}
                onResize={(delta) => resize('height', delta)}
                onCapturedResizeStart={onCapturedResizeStart}
            />
        </>
    );
}

/** The title row of a window that is not a device window. */
export function PlainTitleRow({
    label,
    labelColor,
    titleId,
    movement,
    onDetach,
    onDismiss,
}: {
    label: string;
    labelColor: string;
    titleId: string;
    movement: TitleMovement;
    onDetach?: () => void;
    onDismiss: () => void;
}): ReactElement {
    return (
        <Row shrink={false} className="relative z-10 gap-1 border-b border-border/30 bg-window-title-row pl-2 pr-1">
            <button
                type="button"
                aria-label={`Move ${label} panel`}
                title="Drag or use arrow keys to move"
                className="flex min-w-0 flex-1 cursor-move touch-none select-none items-center gap-2 py-1.5 text-left"
                {...movement}
            >
                <GripHorizontal aria-hidden="true" className="size-3.5 text-muted-foreground" />
                <span id={titleId} className={`truncate text-xs uppercase tracking-wider ${labelColor}`}>
                    {label}
                </span>
            </button>
            {onDetach === undefined ? null : (
                <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    onClick={onDetach}
                    aria-label={`Open ${label} in separate window`}
                    title="Open in separate window"
                    data-testid="detach-panel-device"
                >
                    <ExternalLink className="size-3.5" aria-hidden="true" />
                </Button>
            )}
            <Button variant="ghost" size="icon-xs" onClick={onDismiss} aria-label={`Close ${label}`}>
                <X className="size-3.5" />
            </Button>
        </Row>
    );
}

/** The tab host and body under the title row. Null hosts mean a window that is not a device window. */
export function DevicePanelBelowTitle({
    hosts,
    onTabsHost,
    children,
}: {
    hosts: ComponentProps<typeof DevicePanelHeaderProvider>['hosts'];
    onTabsHost: (host: HTMLDivElement | null) => void;
    children: ReactNode;
}): ReactElement {
    return (
        <div data-testid="floating-device-panel-below-title" className="device-window-below-title">
            {hosts === null ? null : (
                // Outside the body, so it stays put and its line runs the full width. The width handle
                // lies over its right end, which a tab strip's scroll key has to stay clear of. The window
                // clips at its border, so the keys' focus outlines are drawn inside them.
                <div
                    ref={onTabsHost}
                    data-testid="floating-device-panel-tabs"
                    className="relative z-10 shrink-0 [--daw-tab-strip-end-inset:5px] [--daw-tab-strip-side-padding:var(--device-window-inset)] [&_button]:focus-visible:ring-inset"
                />
            )}
            <div
                data-testid="floating-device-panel-body"
                className={cn(
                    'relative isolate min-h-0 flex-1 overflow-auto overscroll-contain',
                    hosts === null
                        ? 'mr-[5px]'
                        : ['[--device-window-width:100cqw]', DEVICE_BODY_SCROLLBAR_ROOM, DEVICE_BODY_SCROLL_ROOM_LEFT]
                )}
            >
                <DevicePanelHeaderProvider hosts={hosts}>{children}</DevicePanelHeaderProvider>
            </div>
        </div>
    );
}
