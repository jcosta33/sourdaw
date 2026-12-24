import { type ComponentProps, type ReactElement, type RefObject, useLayoutEffect, useRef, useState } from 'react';

import { X } from 'lucide-react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

type TitleMovement = Pick<
    ComponentProps<'button'>,
    'onPointerDown' | 'onPointerMove' | 'onPointerUp' | 'onPointerCancel' | 'onLostPointerCapture' | 'onKeyDown'
>;

/** Below this width of its own the row takes two lines. */
const STACK_BELOW_PX = 640;

/** Read before the first paint. A row with no width has not been laid out, so it counts as wide. */
function useStackedRow(): { rowRef: RefObject<HTMLDivElement | null>; stacked: boolean } {
    const rowRef = useRef<HTMLDivElement>(null);
    const [stacked, setStacked] = useState(false);

    useLayoutEffect(() => {
        const row = rowRef.current;
        if (!row) {
            return undefined;
        }
        const measure = (): void => setStacked(row.clientWidth > 0 && row.clientWidth < STACK_BELOW_PX);
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(row);
        return () => observer.disconnect();
    }, []);

    return { rowRef, stacked };
}

/**
 * Whether a scroller has something to scroll. It takes the pointer then, for its scrollbar and the wheel;
 * otherwise presses on its empty space belong to the move control behind it.
 */
function useScrollOverflow(): { scrollerRef: RefObject<HTMLDivElement | null>; overflows: boolean } {
    const scrollerRef = useRef<HTMLDivElement>(null);
    const [overflows, setOverflows] = useState(false);

    useLayoutEffect(() => {
        const scroller = scrollerRef.current;
        if (!scroller) {
            return undefined;
        }
        const measure = (): void =>
            setOverflows(scroller.scrollHeight > scroller.clientHeight || scroller.scrollWidth > scroller.clientWidth);
        const observer = new ResizeObserver(measure);
        // The host too: slot content can grow or shrink while the scroller keeps its size.
        for (const element of [scroller, ...scroller.children]) {
            observer.observe(element);
        }
        return () => observer.disconnect();
    }, []);

    return { scrollerRef, overflows };
}

/** The scroller round one of the hosts a panel draws into. It takes no room while its host is empty. */
function HeaderScroller({
    testId,
    className,
    onHost,
}: {
    testId: string;
    className: string;
    onHost: (host: HTMLDivElement | null) => void;
}): ReactElement {
    const { scrollerRef, overflows } = useScrollOverflow();

    return (
        // The padding and matching margin keep focus rings inside the scroller's clip, and the scroll padding
        // keeps the ring of a control that focus scrolls into view inside it too.
        <div
            ref={scrollerRef}
            data-testid={testId}
            className={cn(
                'pointer-events-none relative -m-0.5 flex min-h-0 min-w-0 scroll-p-0.5 flex-col self-stretch overflow-y-auto p-0.5 [justify-content:safe_center] has-[>:empty]:hidden',
                className,
                overflows && 'pointer-events-auto'
            )}
        >
            <div ref={onHost} data-header-host="" className="flex min-w-0" />
        </div>
    );
}

/**
 * The move control covers the whole row and comes first, so empty space moves the window and Tab reads the
 * row as it is drawn. What lies over it is transparent to the pointer apart from real controls. A narrow row
 * keeps the actions and close beside the name and puts the preset on a line under them. The two slots and
 * close are keyed, so changing their order moves them without remounting what a panel drew into them. The
 * slots scroll once the row reaches half the window's height, and close stays outside their scrollers.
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
    const { rowRef, stacked } = useStackedRow();

    const preset = (
        <HeaderScroller
            key="preset"
            testId="floating-device-panel-preset-scroller"
            className={stacked ? 'col-span-3 col-start-1 row-start-2' : ''}
            onHost={onPresetHost}
        />
    );
    const actions = (
        <HeaderScroller
            key="actions"
            testId="floating-device-panel-actions-scroller"
            // Narrow: at most about a quarter of the window's height, and never less than one line and its ring.
            className={cn(
                'peer/actions',
                stacked ? 'col-start-2 row-start-1 max-h-[max(25cqh,32px)] justify-self-end' : 'ml-auto'
            )}
            onHost={onActionsHost}
        />
    );
    const close = (
        <Button
            key="close"
            variant="ghost"
            size="icon-panel"
            // The margins put the key midway above the row's line, at its right end. Narrow: it stays at the top.
            className={cn(
                'pointer-events-auto relative mb-px',
                stacked
                    ? 'col-start-3 row-start-1 self-start'
                    : 'ml-auto self-center peer-has-[>:not(:empty)]/actions:ml-2'
            )}
            onClick={onDismiss}
            aria-label={`Close ${label}`}
        >
            <X />
        </Button>
    );

    return (
        <Row
            ref={rowRef}
            shrink={false}
            gap={2.5}
            className={cn(
                'relative z-10 max-h-[50cqh] min-h-[43px] border-b border-shadow-edge py-1.5 pl-[13px] pr-[9px] shadow-[0_1px_0_var(--color-edge-sheet)]',
                stacked &&
                    // A lone first line is centred in the row rather than stretched to it.
                    'grid grid-cols-[auto_minmax(0,1fr)_auto] grid-rows-[auto] auto-rows-[minmax(0,1fr)] gap-y-1.5 [align-content:safe_center]'
            )}
        >
            <button
                type="button"
                aria-label={`Move ${label} panel`}
                title="Drag or use arrow keys to move"
                className="absolute inset-0 cursor-move touch-none select-none rounded-t-[5px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:daw-forced-focus"
                {...movement}
            />
            <div
                className={cn(
                    'pointer-events-none relative flex min-w-0 shrink-0 items-center gap-2.5',
                    // As tall as close and its margin, so the name stays level with close over a taller first line.
                    stacked ? 'col-start-1 row-start-1 h-[29px] self-start' : 'mr-2.5'
                )}
            >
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
            {stacked ? [actions, close, preset] : [preset, actions, close]}
        </Row>
    );
}
