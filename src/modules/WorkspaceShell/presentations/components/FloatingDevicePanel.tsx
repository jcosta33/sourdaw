import {
    type ComponentProps,
    type Dispatch,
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

import { GripHorizontal, X } from 'lucide-react';

import { DawUtilityPanel } from '#/components/daw/DawUtilityPanel';
import { DevicePanelHeaderProvider } from '#/components/daw/DevicePanelHeader';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { DragResizeHandle } from '#/components/ui/DragResizeHandle';
import { clamp } from '#/utils/Math/clamp';
import { cn } from '#/utils/Styles/cn';
import { beginDragGesture, isDragGestureActive, isPlainEscapePress } from '#/utils/UI/activeDragGesture';

import { type ShowDevicePanelGenericPayload } from '../../events/WorkspaceEvents';
import { useOpeningPointerAdmission } from '../hooks/useOpeningPointerAdmission';

type Size = { width: number; height: number };
export type DevicePanelGeometry = Size & { left: number; top: number };

const DEFAULT_SIZE: Size = { width: 1200, height: 760 };
const MIN_SIZE: Size = { width: 320, height: 160 };

function fitGeometry(preferred: DevicePanelGeometry | null, area: Size): DevicePanelGeometry {
    const width = Math.min((preferred ?? DEFAULT_SIZE).width, area.width);
    const height = Math.min((preferred ?? DEFAULT_SIZE).height, area.height);
    const slackX = area.width - width;
    const slackY = area.height - height;
    return {
        width,
        height,
        left: clamp(preferred?.left ?? slackX / 2, 0, slackX),
        top: clamp(preferred?.top ?? slackY / 2, 0, slackY),
    };
}

type FloatingDevicePanelProps = {
    label: string;
    labelColor: string;
    borderColor: string;
    /** Turns the title row into the device window's row, which panels can put controls in. */
    deviceColor?: string;
    geometry: DevicePanelGeometry | null;
    openingPointer?: ShowDevicePanelGenericPayload['openingPointer'];
    setGeometry: Dispatch<SetStateAction<DevicePanelGeometry | null>>;
    otherSurfaceOwnsEscape: (dialog: Element | null, target: EventTarget | null) => boolean;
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
        document.getElementById('main-content')?.focus({ preventScroll: true });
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
    area: Size,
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
    return { left: geometry.left, top: geometry.top, width: geometry.width, height: geometry.height };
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
    area: Size,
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
    area: Size,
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
// lie over the body and the title row.
const FLAT_SHEET_HANDLE =
    'z-20 border-transparent bg-transparent after:opacity-0 hover:border-border-hairline hover:after:opacity-100 active:border-border-hairline active:after:opacity-100 focus-visible:border-border-hairline focus-visible:bg-surface-raised focus-visible:after:opacity-100';

// Below 1200 by 656 a device body scrolls, and its scrollbars need to clear the handles that lie over its
// edges. The queries read inside the window's 1px border, hence 2px less.
const DEVICE_BODY_SCROLLBAR_ROOM =
    '@max-[1198px]/device-window:mr-[5px] @max-[1198px]/device-window:mb-[5px] [@container_device-window_(height<654px)]:mr-[5px] [@container_device-window_(height<654px)]:mb-[5px]';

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

type TitleMovement = Pick<
    ComponentProps<'button'>,
    'onPointerDown' | 'onPointerMove' | 'onPointerUp' | 'onPointerCancel' | 'onLostPointerCapture' | 'onKeyDown'
>;

/**
 * The move control covers the whole row and comes first, so empty space moves the window and Tab reads the
 * row as it is drawn. What lies over it is transparent to the pointer apart from real controls. In a narrow
 * window a row with slot content stacks them under the name. The slots scroll once the row reaches half
 * the window's height, and close stays outside their scroller.
 */
function DeviceTitleRow({
    label,
    titleId,
    deviceColor,
    movement,
    onPresetHost,
    onActionsHost,
    onDismiss,
}: {
    label: string;
    titleId: string;
    deviceColor: string;
    movement: TitleMovement;
    onPresetHost: (host: HTMLDivElement | null) => void;
    onActionsHost: (host: HTMLDivElement | null) => void;
    onDismiss: () => void;
}): ReactElement {
    return (
        <Row
            shrink={false}
            gap={2.5}
            className="relative z-10 max-h-[50cqh] min-h-[43px] border-b border-shadow-edge py-1.5 pl-[13px] pr-[9px] shadow-[0_1px_0_var(--color-edge-sheet)] @max-[640px]/device-window:has-[[data-header-host]>*]:flex-col @max-[640px]/device-window:has-[[data-header-host]>*]:items-stretch @max-[640px]/device-window:has-[[data-header-host]>*]:gap-1.5"
        >
            <button
                type="button"
                aria-label={`Move ${label} panel`}
                title="Drag or use arrow keys to move"
                className="absolute inset-0 cursor-move touch-none select-none rounded-t-[5px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:daw-forced-focus"
                {...movement}
            />
            <div className="pointer-events-none relative flex min-w-0 shrink-0 items-center gap-2.5">
                <span
                    aria-hidden="true"
                    data-testid="floating-device-panel-mark"
                    className="pointer-events-none h-4 w-[3px] shrink-0 rounded-[1px] forced-colors:bg-[CanvasText]"
                    style={{ backgroundColor: deviceColor }}
                />
                <span
                    id={titleId}
                    className="pointer-events-none min-w-0 truncate text-[15px] font-medium leading-5 text-text-primary"
                >
                    {label}
                </span>
            </div>
            <div className="pointer-events-none relative flex min-h-0 min-w-0 flex-auto gap-2.5 self-stretch @max-[640px]/device-window:has-[[data-header-host]>*]:[&>[data-slot=button]]:self-end">
                {/* The padding and matching margin keep focus rings inside the scroller's clip. */}
                <div
                    data-testid="floating-device-panel-slots"
                    className="pointer-while-scrollable -m-0.5 flex min-h-0 min-w-0 flex-1 flex-wrap items-center gap-2.5 overflow-y-auto p-0.5 [align-content:safe_center] @max-[640px]/device-window:has-[[data-header-host]>*]:pointer-events-auto"
                >
                    <div
                        ref={onPresetHost}
                        data-header-host=""
                        className="ml-2.5 flex min-w-0 empty:hidden @max-[640px]/device-window:ml-0"
                    />
                    <div
                        ref={onActionsHost}
                        data-header-host=""
                        className="ml-auto flex min-w-0 @max-[640px]/device-window:ml-0"
                    />
                </div>
                <Button
                    variant="ghost"
                    size="icon-sm"
                    className="pointer-events-auto ml-2.5 self-center @max-[640px]/device-window:ml-auto"
                    onClick={onDismiss}
                    aria-label={`Close ${label}`}
                >
                    <X className="size-3.5" />
                </Button>
            </div>
        </Row>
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
    borderColor,
    deviceColor,
    geometry,
    openingPointer,
    setGeometry,
    otherSurfaceOwnsEscape,
    onClose,
    children,
}: FloatingDevicePanelProps): ReactElement {
    const titleId = useId();
    const workspaceRef = useRef<HTMLDivElement>(null);
    const widthHandleRef = useRef<HTMLDivElement>(null);
    const heightHandleRef = useRef<HTMLDivElement>(null);
    const area = useWorkspaceArea(workspaceRef);
    // State rather than refs: the slots can only portal once their hosts exist, and a ref callback's
    // update is applied before the first paint.
    const [presetHost, setPresetHost] = useState<HTMLDivElement | null>(null);
    const [actionsHost, setActionsHost] = useState<HTMLDivElement | null>(null);
    const headerHosts = deviceColor === undefined ? null : { preset: presetHost, actions: actionsHost };
    const bounds = fitGeometry(geometry, area);

    const { dialogRef, dismiss } = useDevicePanelFocus(onClose, otherSurfaceOwnsEscape);
    useOpeningPointerAdmission(dialogRef, openingPointer);
    const { flushMovement, focusResize, blurResize, ...titleMovement } = useTitleMovement(
        bounds,
        area,
        setGeometry,
        dialogRef
    );

    function resize(axis: keyof Size, delta: number): void {
        flushMovement();
        setGeometry((previous) => {
            const fitted = fitGeometry(previous, area);
            const origin = axis === 'width' ? fitted.left : fitted.top;
            const maximum = area[axis] - origin;
            return { ...fitted, [axis]: clamp(fitted[axis] + delta, Math.min(MIN_SIZE[axis], maximum), maximum) };
        });
    }

    return (
        <div ref={workspaceRef} className="pointer-events-none absolute inset-[16px] z-30">
            <DawUtilityPanel
                ref={dialogRef}
                role="dialog"
                aria-modal="false"
                data-device-editor=""
                aria-labelledby={titleId}
                tabIndex={-1}
                style={bounds}
                onFocusCapture={(event) => {
                    if (event.target === widthHandleRef.current || event.target === heightHandleRef.current) {
                        focusResize();
                    }
                }}
                onBlurCapture={(event) => {
                    if (event.target === widthHandleRef.current || event.target === heightHandleRef.current) {
                        blurResize();
                    }
                }}
                // The device window's row and body size themselves against the window.
                className={`pointer-events-auto absolute isolate focus:outline-none ${borderColor}${
                    deviceColor === undefined ? '' : ' [container:device-window/size]'
                }`}
            >
                {deviceColor === undefined ? (
                    <Row
                        shrink={false}
                        className="relative z-10 gap-1 border-b border-border/30 bg-surface-app pl-2 pr-1"
                    >
                        <button
                            type="button"
                            aria-label={`Move ${label} panel`}
                            title="Drag or use arrow keys to move"
                            className="flex min-w-0 flex-1 cursor-move touch-none select-none items-center gap-2 py-1.5 text-left"
                            {...titleMovement}
                        >
                            <GripHorizontal aria-hidden="true" className="size-3.5 text-muted-foreground" />
                            <span
                                id={titleId}
                                className={`truncate text-xs font-bold uppercase tracking-wider ${labelColor}`}
                            >
                                {label}
                            </span>
                        </button>
                        <Button variant="ghost" size="icon-xs" onClick={dismiss} aria-label={`Close ${label}`}>
                            <X className="size-3.5" />
                        </Button>
                    </Row>
                ) : (
                    <DeviceTitleRow
                        label={label}
                        titleId={titleId}
                        deviceColor={deviceColor}
                        movement={titleMovement}
                        onPresetHost={setPresetHost}
                        onActionsHost={setActionsHost}
                        onDismiss={dismiss}
                    />
                )}
                <div
                    data-testid="floating-device-panel-body"
                    className={cn(
                        'relative isolate min-h-0 flex-1 overflow-auto overscroll-contain',
                        deviceColor === undefined ? 'mr-[5px]' : DEVICE_BODY_SCROLLBAR_ROOM
                    )}
                >
                    <DevicePanelHeaderProvider hosts={headerHosts}>{children}</DevicePanelHeaderProvider>
                </div>
                <DevicePanelResizeHandles
                    label={label}
                    area={area}
                    bounds={bounds}
                    widthHandleRef={widthHandleRef}
                    heightHandleRef={heightHandleRef}
                    resize={resize}
                    flatSheet={deviceColor !== undefined}
                />
            </DawUtilityPanel>
        </div>
    );
}
