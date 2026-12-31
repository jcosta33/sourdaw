import { type ComponentProps, type DragEvent, type KeyboardEvent, type ReactElement, useId, useState } from 'react';

import { type LucideIcon } from 'lucide-react';

import { type ClosedProps } from '#/components/closedProps';
import { FOCUS_ROW_CLASS_NAME } from '#/components/daw/rowState';
import { useFocusScrollHold } from '#/components/daw/useFocusScrollHold';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

type DawBrowserRowProps = ClosedProps<{
    icon: LucideIcon;
    label: string;
    /** The accessible description, and the tooltip unless `hasTooltip` is false. */
    description: string;
    count?: number;
    /** The route this row opens; focus returns here when Back pops to the list. */
    routeId?: string;
    /** False where the row shows no tooltip for its description. */
    hasTooltip?: boolean;
    /** A quieter name, for an action under the list. */
    isQuiet?: boolean;
    /** Replaces the visible name and count as the accessible name, when the row needs more context. */
    accessibleName?: string;
    /** A mark at the right edge that shows under the pointer and on keyboard focus. */
    hoverMark?: LucideIcon;
    /** Makes the row draggable; the handler fills the drag data. */
    onDragStart?: (event: DragEvent<HTMLButtonElement>) => void;
    /** True for a row whose every press adds something, so a held Enter presses it once. */
    isSinglePress?: boolean;
    onClick: () => void;
}>;

type RowButtonProps = ComponentProps<'button'> & { descriptionId: string; isSinglePress?: boolean };

// The browser presses a button on every repeat of a held Enter, and on Space only once, at its release.
const ignoreRepeatedEnter = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key === 'Enter' && event.repeat) {
        event.preventDefault();
    }
};

/**
 * The row's button. It drops the description an open tooltip adds: the row already describes itself with the same
 * text, which would be read twice.
 */
const RowButton = ({
    descriptionId,
    isSinglePress,
    onDragStart,
    className,
    'aria-describedby': _tooltipDescription,
    children,
    ...props
}: RowButtonProps): ReactElement => {
    const isDraggable = onDragStart !== undefined;

    return (
        <button
            {...props}
            type="button"
            aria-describedby={descriptionId}
            className={cn(className, isDraggable ? 'cursor-grab active:cursor-grabbing' : undefined)}
            draggable={isDraggable ? true : undefined}
            onDragStart={onDragStart}
            onKeyDown={isSinglePress ? ignoreRepeatedEnter : undefined}
        >
            {children}
        </button>
    );
};

type RowEndProps = {
    count: number | undefined;
    countId: string;
    mark: LucideIcon | undefined;
};

const RowEnd = ({ count, countId, mark: Mark }: RowEndProps): ReactElement => (
    <>
        {count === undefined ? null : (
            <span id={countId} className="shrink-0 text-[11px] text-[var(--color-browser-row-meta)] tabular-nums">
                {count}
            </span>
        )}
        {Mark === undefined ? null : (
            <Mark
                className="size-3.5 shrink-0 text-[var(--color-browser-row-glyph)] opacity-0 transition-opacity group-hover/browser-row:opacity-100 group-focus-visible/browser-row:opacity-100"
                aria-hidden="true"
            />
        )}
    </>
);

const RowTooltip = ({ text, children }: { text: string; children: ReactElement }): ReactElement => {
    const [isOpen, setIsOpen] = useState(false);
    const focusScrollHold = useFocusScrollHold();

    return (
        <Tooltip
            open={isOpen}
            onOpenChange={(open) => {
                if (open || !focusScrollHold.isHeld()) {
                    setIsOpen(open);
                }
            }}
        >
            <TooltipTrigger
                asChild
                onFocus={(event) => {
                    // Focus that a script puts back after a mouse click is not keyboard focus.
                    if (!event.currentTarget.matches(':focus-visible')) {
                        event.preventDefault();
                        return;
                    }
                    focusScrollHold.start();
                }}
                // Each way of closing it on purpose ends the hold first: here, on Escape and on a press.
                onBlur={focusScrollHold.release}
                onPointerDown={focusScrollHold.release}
                onClick={focusScrollHold.release}
            >
                {children}
            </TooltipTrigger>
            <TooltipContent side="right" onEscapeKeyDown={focusScrollHold.release}>
                {text}
            </TooltipContent>
        </Tooltip>
    );
};

/** A flat one-line browser row: the glyph, the name, and the count or hover mark at the right edge. */
export const DawBrowserRow = ({
    icon: Icon,
    label,
    description,
    count,
    routeId,
    hasTooltip = true,
    isQuiet,
    accessibleName,
    hoverMark,
    onDragStart,
    isSinglePress,
    onClick,
}: DawBrowserRowProps): ReactElement => {
    const labelId = useId();
    const countId = useId();
    const descriptionId = useId();
    const visibleNameIds = count === undefined ? labelId : `${labelId} ${countId}`;

    const row = (
        <RowButton
            descriptionId={descriptionId}
            data-route-id={routeId}
            aria-label={accessibleName}
            aria-labelledby={accessibleName === undefined ? visibleNameIds : undefined}
            className={cn(
                'group/browser-row flex h-8 w-full min-w-0 items-center gap-3 rounded-[4px] py-0 pr-2.5 pl-3 text-left hover:bg-[var(--color-browser-row-hover)] transition-colors',
                isQuiet ? 'text-text-secondary hover:text-foreground' : undefined,
                FOCUS_ROW_CLASS_NAME,
                FORCED_EDGE_CLASS_NAME
            )}
            isSinglePress={isSinglePress}
            onDragStart={onDragStart}
            onClick={onClick}
        >
            <Icon
                className="size-4 shrink-0 text-[var(--color-browser-row-glyph)]"
                strokeWidth={1.2}
                aria-hidden="true"
            />
            <span
                id={labelId}
                className={cn(
                    'min-w-0 flex-1 truncate text-[13px] leading-[1.3]',
                    isQuiet ? undefined : 'text-text-name group-hover/browser-row:text-text-primary'
                )}
            >
                {label}
            </span>
            <RowEnd count={count} countId={countId} mark={hoverMark} />
            <span id={descriptionId} hidden>
                {description}
            </span>
        </RowButton>
    );

    if (!hasTooltip) {
        return row;
    }

    return <RowTooltip text={description}>{row}</RowTooltip>;
};
