import { type ComponentProps, type ReactElement, type RefObject, useLayoutEffect, useRef, useState } from 'react';

import { ExternalLink, X } from 'lucide-react';

import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

export type TitleMovement = Pick<
    ComponentProps<'button'>,
    'onPointerDown' | 'onPointerMove' | 'onPointerUp' | 'onPointerCancel' | 'onLostPointerCapture' | 'onKeyDown'
>;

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
        // keeps the ring of a control that focus scrolls into view inside it too. In a low window the slot's lines
        // do not all fit and it scrolls, with no room for a bar.
        <div
            ref={scrollerRef}
            data-testid={testId}
            className={cn(
                'pointer-events-none relative -m-0.5 flex min-h-0 min-w-0 scroll-p-0.5 flex-col self-stretch overflow-y-auto p-0.5 [justify-content:safe_center] scrollbar-none! has-[>:empty]:hidden',
                className,
                overflows && 'pointer-events-auto'
            )}
        >
            <div ref={onHost} data-header-host="" className="flex min-w-0" />
        </div>
    );
}

/** The device's mark and name. Both let a press through to the move control behind them. */
function DeviceName({
    stacked,
    label,
    titleId,
    deviceColor,
}: {
    stacked: boolean;
    label: string;
    titleId: string;
    deviceColor: string;
}): ReactElement {
    return (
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
                className="pointer-events-none h-4 w-[3px] shrink-0 rounded-[1px] forced-colors:bg-[CanvasText]!"
                style={{ backgroundColor: deviceColor }}
            />
            <span
                id={titleId}
                className="pointer-events-none min-w-0 truncate text-[15px] [font-weight:var(--weight-medium)] leading-5 text-text-name"
            >
                {label}
            </span>
        </div>
    );
}

function getCloseButtonClassName({ stacked, hasDetach }: { stacked: boolean; hasDetach: boolean }): string {
    const base =
        'pointer-events-auto relative mb-px -mr-[min(9.625px,calc(var(--device-window-inset)-1px))] [&_svg]:translate-x-[max(0px,calc(10.625px-var(--device-window-inset)))]';
    if (hasDetach) {
        return cn(base, stacked ? 'self-start' : 'self-center');
    }
    return cn(
        base,
        stacked ? 'col-start-3 row-start-1 self-start' : 'ml-auto self-center peer-has-[>:not(:empty)]/actions:ml-2'
    );
}

function DeviceTrailingControls({
    stacked,
    label,
    onDetach,
    onDismiss,
}: {
    stacked: boolean;
    label: string;
    onDetach?: () => void;
    onDismiss: () => void;
}): ReactElement {
    const closeButton = (
        <Button
            key="close"
            variant="ghost"
            size="icon-panel"
            // The margins put the key midway above the row's line, at its right end. Narrow: it stays at the top.
            // The cross, not the key, ends on the window's inner edge: it is drawn 9.625px inside the 28px key, so
            // the key reaches past the edge. It stops 1px short of the window's border, which would clip its focus
            // outline, and where the edge is too close for that the cross moves over inside the key instead.
            className={getCloseButtonClassName({ stacked, hasDetach: onDetach !== undefined })}
            onClick={onDismiss}
            aria-label={`Close ${label}`}
        >
            <X />
        </Button>
    );

    if (onDetach === undefined) {
        return closeButton;
    }

    return (
        <div
            key="window-controls"
            className={cn(
                'pointer-events-none relative flex items-center gap-1',
                stacked
                    ? 'col-start-3 row-start-1 self-start'
                    : 'ml-auto self-center peer-has-[>:not(:empty)]/actions:ml-2'
            )}
        >
            <Button
                type="button"
                variant="ghost"
                size="icon-panel"
                className={cn('pointer-events-auto relative mb-px', stacked ? 'self-start' : 'self-center')}
                onClick={onDetach}
                aria-label={`Open ${label} in separate window`}
                title="Open in separate window"
                data-testid="detach-panel-device"
            >
                <ExternalLink aria-hidden="true" />
            </Button>
            {closeButton}
        </div>
    );
}

/**
 * The move control covers the whole row and comes first, so empty space moves the window and Tab reads the
 * row as it is drawn. What lies over it is transparent to the pointer apart from real controls. A narrow row
 * keeps the actions and close beside the name and puts the preset on a line under them. The two slots and
 * close are keyed, so changing their order moves them without remounting what a panel drew into them. In a
 * low window the slots scroll, and close stays outside their scrollers.
 */
export function DeviceTitleRow({
    stacked,
    label,
    titleId,
    deviceColor,
    movement,
    onPresetHost,
    onActionsHost,
    onDetach,
    onDismiss,
}: {
    /** Two lines rather than one, for a window too narrow to hold the row on one. */
    stacked: boolean;
    label: string;
    titleId: string;
    deviceColor: string;
    movement: TitleMovement;
    onPresetHost: (host: HTMLDivElement | null) => void;
    onActionsHost: (host: HTMLDivElement | null) => void;
    onDetach?: () => void;
    onDismiss: () => void;
}): ReactElement {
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
            // Narrow: at most about a quarter of the window's height, and never less than two lines and their ring.
            className={cn(
                'peer/actions',
                stacked ? 'col-start-2 row-start-1 max-h-[max(25cqh,75px)] justify-self-end' : 'ml-auto'
            )}
            onHost={onActionsHost}
        />
    );
    const trailingControls = (
        <DeviceTrailingControls
            key={onDetach === undefined ? 'close' : 'window-controls'}
            stacked={stacked}
            label={label}
            onDetach={onDetach}
            onDismiss={onDismiss}
        />
    );

    return (
        <Row
            shrink={false}
            gap={2.5}
            className={cn(
                'relative z-10 min-h-[43px] border-b border-shadow-edge px-(--device-window-inset) py-1.5 shadow-[0_1px_0_var(--color-edge-sheet)]',
                // The preset line has what a one-line first row, the padding, gap and border (48px together)
                // leave of half the window, and never less than a line of keys, however tall the first row is.
                // A lone first line is centred in the row rather than stretched to it.
                stacked
                    ? 'grid grid-cols-[auto_minmax(0,1fr)_auto] grid-rows-[auto] auto-rows-[fit-content(max(28px,calc(50cqh_-_48px)))] gap-y-1.5 [align-content:safe_center]'
                    : 'max-h-[50cqh]'
            )}
        >
            <button
                type="button"
                aria-label={`Move ${label} panel`}
                title="Drag or use arrow keys to move"
                className="absolute inset-0 cursor-move touch-none select-none rounded-t-[5px] focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring focus-visible:daw-forced-focus"
                {...movement}
            />
            <DeviceName stacked={stacked} label={label} titleId={titleId} deviceColor={deviceColor} />
            {stacked ? [actions, trailingControls, preset] : [preset, actions, trailingControls]}
        </Row>
    );
}
