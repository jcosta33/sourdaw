import { type ComponentProps, type ReactElement, type RefObject, useLayoutEffect, useRef, useState } from 'react';

import { X } from 'lucide-react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

type TitleMovement = Pick<
    ComponentProps<'button'>,
    'onPointerDown' | 'onPointerMove' | 'onPointerUp' | 'onPointerCancel' | 'onLostPointerCapture' | 'onKeyDown'
>;

/**
 * Whether the slot area has something to scroll. It takes the pointer then, for its scrollbar and the wheel,
 * and always in the stacked narrow layout; otherwise presses on its empty space belong to the move control
 * behind it.
 */
function useScrollOverflow(): { scrollerRef: RefObject<HTMLDivElement | null>; overflows: boolean } {
    const scrollerRef = useRef<HTMLDivElement>(null);
    const [overflows, setOverflows] = useState(false);

    useLayoutEffect(() => {
        const scroller = scrollerRef.current;
        if (!scroller) {
            return undefined;
        }
        const measure = (): void => setOverflows(scroller.scrollHeight > scroller.clientHeight);
        const observer = new ResizeObserver(measure);
        // The hosts too: slot content can grow or shrink while the scroller keeps its size.
        for (const element of [scroller, ...scroller.children]) {
            observer.observe(element);
        }
        return () => observer.disconnect();
    }, []);

    return { scrollerRef, overflows };
}

/**
 * The move control covers the whole row and comes first, so empty space moves the window and Tab reads the
 * row as it is drawn. What lies over it is transparent to the pointer apart from real controls. In a narrow
 * window a row with slot content stacks them under the name. The slots scroll once the row reaches half
 * the window's height, and close stays outside their scroller.
 */
export function DeviceTitleRow({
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
    const { scrollerRef, overflows } = useScrollOverflow();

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
            <div className="pointer-events-none relative flex min-h-0 min-w-0 flex-auto gap-2.5 self-stretch ml-2.5 @max-[640px]/device-window:ml-0 @max-[640px]/device-window:has-[[data-header-host]>*]:[&>[data-slot=button]]:self-end">
                {/* The padding and matching margin keep focus rings inside the scroller's clip. */}
                <div
                    ref={scrollerRef}
                    data-testid="floating-device-panel-slots"
                    className={cn(
                        '-m-0.5 flex min-h-0 min-w-0 flex-1 flex-wrap items-center gap-2.5 overflow-y-auto p-0.5 [align-content:safe_center] @max-[640px]/device-window:has-[[data-header-host]>*]:pointer-events-auto',
                        overflows && 'pointer-events-auto'
                    )}
                >
                    <div ref={onPresetHost} data-header-host="" className="flex min-w-0 empty:hidden" />
                    <div
                        ref={onActionsHost}
                        data-header-host=""
                        className="ml-auto flex min-w-0 @max-[640px]/device-window:ml-0"
                    />
                </div>
                <Button
                    variant="ghost"
                    size="icon-panel"
                    // The margins put the key midway above the row's line and leave the slots where they are.
                    className="pointer-events-auto mb-px ml-2 self-center @max-[640px]/device-window:ml-auto"
                    onClick={onDismiss}
                    aria-label={`Close ${label}`}
                >
                    <X />
                </Button>
            </div>
        </Row>
    );
}
