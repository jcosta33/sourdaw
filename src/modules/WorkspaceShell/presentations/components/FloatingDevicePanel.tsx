import {
    type ComponentProps,
    type Dispatch,
    type FocusEvent as ReactFocusEvent,
    type KeyboardEvent as ReactKeyboardEvent,
    type PointerEvent as ReactPointerEvent,
    type ReactElement,
    type ReactNode,
    type RefObject,
    type SetStateAction,
    useEffect,
    useId,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';

import { ExternalLink, GripHorizontal, X } from 'lucide-react';

import { DawUtilityPanel } from '#/components/daw/DawUtilityPanel';
import { DevicePanelHeaderProvider } from '#/components/daw/DevicePanelHeader';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { DragResizeHandle } from '#/components/ui/DragResizeHandle';
import { clamp } from '#/utils/Math/clamp';
import { cn } from '#/utils/Styles/cn';
import { beginDragGesture, isDragGestureActive, isPlainEscapePress } from '#/utils/UI/activeDragGesture';
import { getDevicePanelFocusFallback } from '#/utils/UI/getDevicePanelFocusFallback';

import { type ShowDevicePanelGenericPayload } from '../../events/WorkspaceEvents';
import { useOpeningPointerAdmission } from '../hooks/useOpeningPointerAdmission';

import { DeviceTitleRow, type TitleMovement } from './DeviceTitleRow';

type Size = { width: number; height: number };
type Position = { left: number; top: number };
/**
 * Where a window is drawn and how large, which is also what is remembered for the next one. `openedFrom` holds,
 * for each side the user has not resized, which kind of window's opening size it came from: one of the constants
 * below, told apart by identity because both kinds can open a side at the same number.
 */
export type DevicePanelGeometry = Position & Size & { openedFrom: Partial<Record<keyof Size, Size>> };
/** The room a window is fitted into, and the size it takes there until the user sets one. */
type Area = Size & { openingSize: Size };

const DEFAULT_SIZE: Size = { width: 1200, height: 760 };
// Device window panels are drawn for this height. A taller window shows an empty strip above its foot.
const DEVICE_WINDOW_SIZE: Size = { width: 1200, height: 656 };
const MIN_SIZE: Size = { width: 320, height: 160 };
// The device window's row takes two lines below 640px, which its window's two 1px borders make 642.
const TWO_LINE_ROW_BELOW_WINDOW_PX = 642;
// Everything on a device window's inner edge lines up 16px in from the window's outer edge, and 8px in a window
// narrower than 384px, which has no room to spare. The property is that distance less the window's 1px border.
// The title row, the tab row and `device-window-content` read it.
const NARROW_EDGE_BELOW_WINDOW_PX = 384;
const WIDE_EDGE_CLASS_NAME = '[--device-window-inset:15px]';
const NARROW_EDGE_CLASS_NAME = '[--device-window-inset:7px]';

/** A side before it is fitted: the remembered one, unless it only opened at another kind of window's size. */
function preferredSide(preferred: DevicePanelGeometry | null, axis: keyof Size, openingSize: Size) {
    const openedFrom = preferred?.openedFrom[axis];
    if (preferred === null || (openedFrom !== undefined && openedFrom !== openingSize)) {
        return { size: openingSize[axis], openedFrom: openingSize };
    }
    return { size: preferred[axis], openedFrom };
}

function fitGeometry(preferred: DevicePanelGeometry | null, area: Area): DevicePanelGeometry {
    const preferredWidth = preferredSide(preferred, 'width', area.openingSize);
    const preferredHeight = preferredSide(preferred, 'height', area.openingSize);
    const width = Math.min(preferredWidth.size, area.width);
    const height = Math.min(preferredHeight.size, area.height);
    const slackX = area.width - width;
    const slackY = area.height - height;
    return {
        width,
        height,
        left: clamp(preferred?.left ?? slackX / 2, 0, slackX),
        top: clamp(preferred?.top ?? slackY / 2, 0, slackY),
        openedFrom: { width: preferredWidth.openedFrom, height: preferredHeight.openedFrom },
    };
}

type FloatingDevicePanelProps = {
    label: string;
    labelColor: string;
    /** Turns the title row into the device window's row, which panels can put controls in. */
    deviceColor?: string;
    geometry: DevicePanelGeometry | null;
    openingPointer?: ShowDevicePanelGenericPayload['openingPointer'];
    setGeometry: Dispatch<SetStateAction<DevicePanelGeometry | null>>;
    otherSurfaceOwnsEscape: (dialog: Element | null, target: EventTarget | null) => boolean;
    onDetach?: () => void;
    onClose: () => void;
    children: ReactNode;
};

function useDevicePanelFocus(
    onClose: () => void,
    otherSurfaceOwnsEscape: FloatingDevicePanelProps['otherSurfaceOwnsEscape']
) {
    const dialogRef = useRef<HTMLDivElement>(null);
    const openerRef = useRef<HTMLElement | null>(null);

    function restoreFocus(): void {
        const trigger = openerRef.current;
        if (trigger?.isConnected) {
            trigger.focus({ preventScroll: true });
            if (document.activeElement === trigger) {
                return;
            }
        }
        getDevicePanelFocusFallback()?.focus({ preventScroll: true });
    }

    useLayoutEffect(() => {
        const focused = document.activeElement;
        openerRef.current = focused instanceof HTMLElement && focused !== document.body ? focused : null;
        const panel = dialogRef.current;
        panel?.focus({ preventScroll: true });
        return () => {
            // On replacement, an outside control may already own focus and be the new opener.
            if (panel?.contains(document.activeElement) || document.activeElement === document.body) {
                restoreFocus();
            }
        };
    }, []);

    function dismiss(): void {
        restoreFocus();
        onClose();
    }

    useEffect(() => {
        // Remember the Escape owner before a nested control closes or removes its portal.
        // Honor its own preventDefault/stopPropagation before dismissing at document bubble.
        let eligible: KeyboardEvent | null = null;
        const classify = (event: KeyboardEvent): void => {
            eligible = null;
            if (
                !isPlainEscapePress(event) ||
                isDragGestureActive() ||
                otherSurfaceOwnsEscape(dialogRef.current, event.target)
            ) {
                return;
            }
            eligible = event;
        };
        const close = (event: KeyboardEvent): void => {
            if (event === eligible && !event.defaultPrevented) {
                event.preventDefault();
                event.stopPropagation();
                restoreFocus();
                onClose();
            }
        };
        window.addEventListener('keydown', classify, true);
        document.addEventListener('keydown', close);
        return () => {
            window.removeEventListener('keydown', classify, true);
            document.removeEventListener('keydown', close);
        };
    }, [onClose, otherSurfaceOwnsEscape]);

    return { dialogRef, dismiss };
}

/** Capture has already succeeded. Keep a counted Escape owner until this exact drag ends. */
function watchDragEscape(finish: () => void): () => void {
    const releaseMarker = beginDragGesture();
    function cancelOnEscape(event: KeyboardEvent): void {
        if (!isPlainEscapePress(event)) {
            return;
        }
        // Older capture listeners saw the drag marker. Later listeners must not see the
        // same press after finish releases it, even if the virtual keyboard mounted mid-drag.
        event.preventDefault();
        event.stopImmediatePropagation();
        finish();
    }
    function onWindowBlur(event: FocusEvent): void {
        if (event.eventPhase === Event.AT_TARGET) {
            finish();
        }
    }
    window.addEventListener('keydown', cancelOnEscape, true);
    window.addEventListener('blur', onWindowBlur);
    return () => {
        window.removeEventListener('keydown', cancelOnEscape, true);
        window.removeEventListener('blur', onWindowBlur);
        releaseMarker();
    };
}

function watchTitleDrag(target: HTMLButtonElement, pointerId: number, clearDrag: () => void): () => void {
    const stopWatching = watchDragEscape(finish);

    function finish(): void {
        clearDrag();
        stopWatching();
        if (target.hasPointerCapture(pointerId)) {
            target.releasePointerCapture(pointerId);
        }
    }

    return finish;
}

type TitleDrag = {
    id: number;
    x: number;
    y: number;
    start: DevicePanelGeometry;
    current: DevicePanelGeometry;
    moved: boolean;
    syncOnCommit: boolean;
    finish: () => void;
};

function useDragProjection(
    bounds: DevicePanelGeometry,
    area: Area,
    panelRef: RefObject<HTMLDivElement | null>,
    dragRef: RefObject<TitleDrag | null>
) {
    const overriddenSizeRef = useRef({ width: false, height: false });

    function translate(current: DevicePanelGeometry, base: DevicePanelGeometry): void {
        const panel = panelRef.current;
        if (!panel) {
            return;
        }
        panel.style.translate = `${current.left - base.left}px ${current.top - base.top}px`;
        for (const axis of ['width', 'height'] as const) {
            const differs = current[axis] !== base[axis];
            if (differs || overriddenSizeRef.current[axis]) {
                panel.style[axis] = `${current[axis]}px`;
                overriddenSizeRef.current[axis] = differs;
            }
        }
    }

    useLayoutEffect(() => {
        const gesture = dragRef.current;
        if (gesture) {
            if (gesture.syncOnCommit) {
                gesture.current = bounds;
                gesture.syncOnCommit = false;
            }
            translate(gesture.moved ? fitGeometry(gesture.current, area) : bounds, bounds);
        } else if (panelRef.current) {
            panelRef.current.style.removeProperty('translate');
            for (const axis of ['width', 'height'] as const) {
                if (overriddenSizeRef.current[axis]) {
                    panelRef.current.style[axis] = `${bounds[axis]}px`;
                    overriddenSizeRef.current[axis] = false;
                }
            }
        }
    });
    return translate;
}

function copyGeometry(geometry: DevicePanelGeometry): DevicePanelGeometry {
    const { left, top, width, height, openedFrom } = geometry;
    return { left, top, width, height, openedFrom };
}

function useResizeFocus(dragRef: RefObject<TitleDrag | null>, setGeometry: FloatingDevicePanelProps['setGeometry']) {
    const focusedRef = useRef(false);
    return {
        focusedRef,
        focusResize: () => {
            focusedRef.current = true;
            if (dragRef.current?.moved) {
                setGeometry(copyGeometry(dragRef.current.current));
            }
        },
        blurResize: () => {
            focusedRef.current = false;
        },
    };
}

function movePanelByKey(
    event: ReactKeyboardEvent<HTMLButtonElement>,
    area: Area,
    setGeometry: FloatingDevicePanelProps['setGeometry'],
    flushMovement: () => void
): void {
    const directions: Record<string, readonly [number, number]> = {
        ArrowLeft: [-10, 0],
        ArrowRight: [10, 0],
        ArrowUp: [0, -10],
        ArrowDown: [0, 10],
    };
    const step = directions[event.key];
    if (!step) {
        return;
    }
    event.preventDefault();
    flushMovement();
    setGeometry((previous) => {
        const fitted = fitGeometry(previous, area);
        return fitGeometry({ ...fitted, left: fitted.left + step[0], top: fitted.top + step[1] }, area);
    });
}

function useTitleMovement(
    bounds: DevicePanelGeometry,
    area: Area,
    setGeometry: FloatingDevicePanelProps['setGeometry'],
    panelRef: RefObject<HTMLDivElement | null>
) {
    const dragRef = useRef<TitleDrag | null>(null);
    const { focusedRef: resizeFocusedRef, focusResize, blurResize } = useResizeFocus(dragRef, setGeometry);
    const translate = useDragProjection(bounds, area, panelRef, dragRef);

    useLayoutEffect(() => () => dragRef.current?.finish(), []);

    function startMove(event: ReactPointerEvent<HTMLButtonElement>): void {
        if (event.button !== 0 || dragRef.current !== null) {
            return;
        }
        event.currentTarget.setPointerCapture(event.pointerId);
        const finish = watchTitleDrag(event.currentTarget, event.pointerId, () => {
            const gesture = dragRef.current;
            dragRef.current = null;
            if (gesture?.moved) {
                setGeometry(copyGeometry(gesture.current));
            } else {
                panelRef.current?.style.removeProperty('translate');
            }
        });
        dragRef.current = {
            id: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            start: bounds,
            current: bounds,
            moved: false,
            syncOnCommit: false,
            finish,
        };
    }

    function move(event: ReactPointerEvent<HTMLButtonElement>): void {
        const gesture = dragRef.current;
        if (!gesture || gesture.id !== event.pointerId) {
            return;
        }
        gesture.current = fitGeometry(
            {
                ...gesture.start,
                left: gesture.start.left + event.clientX - gesture.x,
                top: gesture.start.top + event.clientY - gesture.y,
            },
            area
        );
        gesture.moved ||= gesture.current.left !== gesture.start.left || gesture.current.top !== gesture.start.top;
        translate(gesture.moved ? gesture.current : bounds, bounds);
        if (resizeFocusedRef.current && gesture.moved) {
            setGeometry(copyGeometry(gesture.current));
        }
    }

    function endMove(event: ReactPointerEvent<HTMLButtonElement>): void {
        if (dragRef.current?.id === event.pointerId) {
            dragRef.current.finish();
        }
    }

    function flushMovement(): void {
        if (dragRef.current) {
            dragRef.current.syncOnCommit = true;
            if (dragRef.current.moved) {
                setGeometry(dragRef.current.current);
            }
        }
    }

    return {
        onPointerDown: startMove,
        onPointerMove: move,
        onPointerUp: endMove,
        onPointerCancel: endMove,
        onLostPointerCapture: endMove,
        onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) =>
            movePanelByKey(event, area, setGeometry, flushMovement),
        flushMovement,
        focusResize,
        blurResize,
    };
}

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

function DevicePanelResizeHandles({
    label,
    area,
    bounds,
    widthHandleRef,
    heightHandleRef,
    resize,
    flatSheet,
}: {
    label: string;
    area: Size;
    bounds: DevicePanelGeometry;
    widthHandleRef: RefObject<HTMLDivElement | null>;
    heightHandleRef: RefObject<HTMLDivElement | null>;
    resize: (axis: keyof Size, delta: number) => void;
    flatSheet: boolean;
}): ReactElement {
    return (
        <>
            <DragResizeHandle
                ref={widthHandleRef}
                side="right"
                className={cn('absolute inset-y-8 right-0 touch-none', flatSheet && FLAT_SHEET_HANDLE)}
                aria-label={`Resize ${label} width`}
                aria-valuemin={Math.min(MIN_SIZE.width, area.width - bounds.left)}
                aria-valuenow={bounds.width}
                aria-valuemax={area.width - bounds.left}
                onResize={(delta) => resize('width', delta)}
                onCapturedResizeStart={watchDragEscape}
            />
            <DragResizeHandle
                ref={heightHandleRef}
                side="bottom"
                className={cn('touch-none', flatSheet && ['absolute inset-x-0 bottom-0', FLAT_SHEET_HANDLE])}
                aria-label={`Resize ${label} height`}
                aria-valuemin={Math.min(MIN_SIZE.height, area.height - bounds.top)}
                aria-valuenow={bounds.height}
                aria-valuemax={area.height - bounds.top}
                onResize={(delta) => resize('height', delta)}
                onCapturedResizeStart={watchDragEscape}
            />
        </>
    );
}

/**
 * The window's move and resize gestures: what the move control takes, what the resize handles take, and the
 * panel's focus capture that reports either handle holding focus.
 */
function usePanelGestures(
    bounds: DevicePanelGeometry,
    area: Area,
    setGeometry: FloatingDevicePanelProps['setGeometry'],
    panelRef: RefObject<HTMLDivElement | null>
) {
    const { flushMovement, focusResize, blurResize, ...titleMovement } = useTitleMovement(
        bounds,
        area,
        setGeometry,
        panelRef
    );
    const widthHandleRef = useRef<HTMLDivElement>(null);
    const heightHandleRef = useRef<HTMLDivElement>(null);
    const isHandle = (target: EventTarget): boolean =>
        target === widthHandleRef.current || target === heightHandleRef.current;

    function resize(axis: keyof Size, delta: number): void {
        flushMovement();
        setGeometry((previous) => {
            const fitted = fitGeometry(previous, area);
            const origin = axis === 'width' ? fitted.left : fitted.top;
            const maximum = area[axis] - origin;
            const sized = clamp(fitted[axis] + delta, Math.min(MIN_SIZE[axis], maximum), maximum);
            if (sized === fitted[axis]) {
                return fitted;
            }
            return { ...fitted, [axis]: sized, openedFrom: { ...fitted.openedFrom, [axis]: undefined } };
        });
    }

    return {
        titleMovement,
        resizeHandles: { widthHandleRef, heightHandleRef, resize },
        focusCapture: {
            onFocusCapture: (event: ReactFocusEvent): void => {
                if (isHandle(event.target)) {
                    focusResize();
                }
            },
            onBlurCapture: (event: ReactFocusEvent): void => {
                if (isHandle(event.target)) {
                    blurResize();
                }
            },
        },
    };
}

/** The title row of a window that is not a device window. */
function PlainTitleRow({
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
function DevicePanelBelowTitle({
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

function useWorkspaceArea(workspaceRef: RefObject<HTMLDivElement | null>): Size {
    const [area, setArea] = useState<Size>({ width: 0, height: 0 });
    useLayoutEffect(() => {
        const element = workspaceRef.current;
        if (!element) {
            return undefined;
        }
        const measure = (): void => setArea({ width: element.clientWidth, height: element.clientHeight });
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(element);
        return () => observer.disconnect();
    }, [workspaceRef]);
    return area;
}

export function FloatingDevicePanel({
    label,
    labelColor,
    deviceColor,
    geometry,
    openingPointer,
    setGeometry,
    otherSurfaceOwnsEscape,
    onDetach,
    onClose,
    children,
}: FloatingDevicePanelProps): ReactElement {
    const titleId = useId();
    const workspaceRef = useRef<HTMLDivElement>(null);
    const workspaceSize = useWorkspaceArea(workspaceRef);
    // A copy per opened window: a side that only opened at an earlier window's size falls back to this
    // window's own opening size, while a side the window already fitted stays put as the room changes.
    const [openingSize] = useState<Size>(() => {
        const opening = deviceColor === undefined ? DEFAULT_SIZE : DEVICE_WINDOW_SIZE;
        return { width: opening.width, height: opening.height };
    });
    const area: Area = { ...workspaceSize, openingSize };
    // State rather than refs: the slots can only portal once their hosts exist, and a ref callback's
    // update is applied before the first paint.
    const [presetHost, setPresetHost] = useState<HTMLDivElement | null>(null);
    const [actionsHost, setActionsHost] = useState<HTMLDivElement | null>(null);
    const [tabsHost, setTabsHost] = useState<HTMLDivElement | null>(null);
    const headerHosts = deviceColor === undefined ? null : { preset: presetHost, actions: actionsHost, tabs: tabsHost };
    const bounds = fitGeometry(geometry, area);
    // No width means the workspace is not measured yet, so the window counts as wide.
    const narrowerThan = (limit: number): boolean => bounds.width > 0 && bounds.width < limit;
    const edgeClassName = narrowerThan(NARROW_EDGE_BELOW_WINDOW_PX) ? NARROW_EDGE_CLASS_NAME : WIDE_EDGE_CLASS_NAME;

    const { dialogRef, dismiss } = useDevicePanelFocus(onClose, otherSurfaceOwnsEscape);
    useOpeningPointerAdmission(dialogRef, openingPointer);
    const { titleMovement, resizeHandles, focusCapture } = usePanelGestures(bounds, area, setGeometry, dialogRef);

    return (
        <div ref={workspaceRef} className="pointer-events-none absolute inset-[16px] z-30">
            <DawUtilityPanel
                ref={dialogRef}
                role="dialog"
                aria-modal="false"
                data-device-editor=""
                aria-labelledby={titleId}
                tabIndex={-1}
                style={{ left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height }}
                {...focusCapture}
                // The device window's row and body size themselves against the window.
                className={cn(
                    'pointer-events-auto absolute isolate focus:outline-none',
                    deviceColor !== undefined && ['[container:device-window/size]', edgeClassName]
                )}
            >
                {deviceColor === undefined ? (
                    <PlainTitleRow
                        label={label}
                        labelColor={labelColor}
                        titleId={titleId}
                        movement={titleMovement}
                        onDetach={onDetach}
                        onDismiss={dismiss}
                    />
                ) : (
                    <DeviceTitleRow
                        stacked={narrowerThan(TWO_LINE_ROW_BELOW_WINDOW_PX)}
                        label={label}
                        titleId={titleId}
                        deviceColor={deviceColor}
                        movement={titleMovement}
                        onPresetHost={setPresetHost}
                        onActionsHost={setActionsHost}
                        onDetach={onDetach}
                        onDismiss={dismiss}
                    />
                )}
                <DevicePanelBelowTitle hosts={headerHosts} onTabsHost={setTabsHost}>
                    {children}
                </DevicePanelBelowTitle>
                <DevicePanelResizeHandles
                    label={label}
                    area={area}
                    bounds={bounds}
                    {...resizeHandles}
                    flatSheet={deviceColor !== undefined}
                />
            </DawUtilityPanel>
        </div>
    );
}
