import {
    type ComponentProps,
    type DragEvent,
    type KeyboardEvent,
    type ReactElement,
    type ReactNode,
    useId,
    useState,
} from 'react';

import { ExternalLink, type LucideIcon } from 'lucide-react';

import { type ClosedProps } from '#/components/closedProps';
import { FOCUS_ROW_CLASS_NAME } from '#/components/daw/rowState';
import { useFocusScrollHold } from '#/components/daw/useFocusScrollHold';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

/** The corner and the side insets every browser row has, for rows that draw their own content. */
export const BROWSER_ROW_EDGE_CLASS_NAME = 'rounded-[4px] pr-2.5 pl-3';

/** The height of a one-line browser row, for rows that draw their own content. */
export const BROWSER_ROW_HEIGHT_CLASS_NAME = 'h-8';

/** A sentence that stands where rows would, at the group titles' inset. */
export const BROWSER_SENTENCE_CLASS_NAME = 'px-1 py-1 text-xs leading-[1.3] text-text-secondary';

/** The flat fill of a browser row under the pointer. */
export const BROWSER_ROW_HOVER_CLASS_NAME = 'hover:bg-[var(--color-browser-row-hover)]';

const GLYPH_CLASS_NAMES = {
    quiet: 'text-[var(--color-browser-row-glyph)]',
    // Sand in the dark theme, umber in the light.
    folder: 'text-[#cbb594] [:root.light_&]:text-[#5a4a36]',
} as const;

const COVERED_MARK_CLASS_NAME =
    'group-hover/browser-row-host:opacity-0 group-focus-within/browser-row-host:opacity-0 group-has-[[aria-expanded=true]]/browser-row-host:opacity-0 [@media(hover:none)]:opacity-0';

type DawBrowserRowProps = ClosedProps<{
    icon: LucideIcon;
    /** `folder` gives a folder's glyph its own warm colour. */
    glyphTone?: keyof typeof GLYPH_CLASS_NAMES;
    label: string;
    /** The accessible description, and the tooltip unless `hasTooltip` is false. */
    description?: string;
    count?: number | string;
    /** A second line, only for something wrong or running. */
    status?: string;
    /** The route this row opens; focus returns here when Back pops to the list. */
    routeId?: string;
    /** False where the row shows no tooltip for its description. */
    hasTooltip?: boolean;
    /** A quieter name, for an action under the list. */
    isQuiet?: boolean;
    /** A muted name, for something that cannot be reached now. */
    isDimmed?: boolean;
    /** Makes the row a toggle, and says whether it is on. */
    isPressed?: boolean;
    /** Makes the row a fold, and says whether it is open. */
    isExpanded?: boolean;
    /** Replaces the visible name and count as the accessible name, when the row needs more context. */
    accessibleName?: string;
    /** A mark at the right edge that shows under the pointer and on keyboard focus. */
    hoverMark?: LucideIcon;
    /** A mark at the right edge that always shows. */
    endMark?: LucideIcon;
    /** A control that takes the end mark's place under the pointer, on focus, while open and on touch. */
    endMarkControl?: ReactElement;
    /** Makes the row draggable; the handler fills the drag data. */
    onDragStart?: (event: DragEvent<HTMLButtonElement>) => void;
    /** True for a row whose every press adds something, so a held Enter presses it once. */
    isSinglePress?: boolean;
    onClick: () => void;
}>;

type RowLook = Pick<DawBrowserRowProps, 'isQuiet' | 'isDimmed' | 'isPressed' | 'status'>;

const rowBackgroundClassName = ({ isPressed }: RowLook): string | string[] => {
    if (isPressed) {
        return 'bg-choice-fill daw-forced-on';
    }
    return [BROWSER_ROW_HOVER_CLASS_NAME, 'group-hover/browser-row-host:bg-[var(--color-browser-row-hover)]'];
};

const rowClassName = ({ isQuiet, isPressed, status }: RowLook): string =>
    cn(
        'group/browser-row flex w-full min-w-0 items-center gap-3 text-left transition-colors',
        BROWSER_ROW_EDGE_CLASS_NAME,
        status === undefined ? [BROWSER_ROW_HEIGHT_CLASS_NAME, 'py-0'] : 'flex-wrap gap-y-0 py-[7.5px]',
        rowBackgroundClassName({ isPressed }),
        isQuiet ? 'text-text-secondary hover:text-foreground' : undefined,
        FOCUS_ROW_CLASS_NAME,
        FORCED_EDGE_CLASS_NAME
    );

const nameClassName = ({ isQuiet, isDimmed, isPressed }: RowLook): string | undefined => {
    if (isPressed) {
        return 'text-choice';
    }
    if (isDimmed) {
        return 'text-muted-foreground';
    }
    if (isQuiet) {
        return undefined;
    }
    return 'text-text-name group-hover/browser-row:text-text-primary group-hover/browser-row-host:text-text-primary';
};

type RowContentProps = {
    /** Without one the name starts where the glyph would. */
    icon?: LucideIcon;
    glyphTone?: keyof typeof GLYPH_CLASS_NAMES;
    label: string;
    labelId: string;
    labelClassName: string | undefined;
    status?: string;
    description?: string;
    descriptionId: string;
    /** The count and marks at the right edge. */
    children: ReactNode;
};

const RowContent = ({
    icon: Icon,
    glyphTone = 'quiet',
    label,
    labelId,
    labelClassName,
    status,
    description,
    descriptionId,
    children,
}: RowContentProps): ReactElement => (
    <>
        {Icon === undefined ? null : (
            <Icon
                className={cn('size-4 shrink-0', GLYPH_CLASS_NAMES[glyphTone])}
                strokeWidth={1.2}
                aria-hidden="true"
            />
        )}
        <span id={labelId} className={cn('min-w-0 flex-1 truncate text-[13px] leading-[1.3]', labelClassName)}>
            {label}
        </span>
        {children}
        {status === undefined ? null : (
            <span className="basis-full truncate pl-7 text-[11px] leading-[1.3] text-[var(--color-browser-row-meta)]">
                {status}
            </span>
        )}
        {description === undefined ? null : (
            <span id={descriptionId} hidden>
                {description}
            </span>
        )}
    </>
);

type RowEndProps = {
    count?: number | string;
    countId?: string;
    hoverMark?: LucideIcon;
    endMark?: LucideIcon;
    isEndMarkCovered?: boolean;
};

const RowEnd = ({
    count,
    countId,
    hoverMark: HoverMark,
    endMark: EndMark,
    isEndMarkCovered,
}: RowEndProps): ReactElement => (
    <>
        {count === undefined ? null : (
            <span id={countId} className="shrink-0 text-[11px] text-[var(--color-browser-row-meta)] tabular-nums">
                {count}
            </span>
        )}
        {HoverMark === undefined ? null : (
            <HoverMark
                className="size-3.5 shrink-0 text-[var(--color-browser-row-glyph)] opacity-0 transition-opacity group-hover/browser-row:opacity-100 group-focus-visible/browser-row:opacity-100"
                aria-hidden="true"
            />
        )}
        {EndMark === undefined ? null : (
            <EndMark
                className={cn(
                    '-ml-1.5 size-3.5 shrink-0 text-[var(--color-browser-row-glyph)] transition-opacity',
                    isEndMarkCovered ? COVERED_MARK_CLASS_NAME : undefined
                )}
                aria-hidden="true"
            />
        )}
    </>
);

/** Lays a control where the row's end mark is, as a sibling of the row so that neither contains the other. */
const RowWithControl = ({ control, children }: { control: ReactElement; children: ReactNode }): ReactElement => (
    <div className="group/browser-row-host relative">
        {children}
        <span className="pointer-events-none absolute top-1 right-[5px] flex size-6 opacity-0 transition-opacity group-hover/browser-row-host:pointer-events-auto group-hover/browser-row-host:opacity-100 group-focus-within/browser-row-host:pointer-events-auto group-focus-within/browser-row-host:opacity-100 has-[[aria-expanded=true]]:pointer-events-auto has-[[aria-expanded=true]]:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
            {control}
        </span>
    </div>
);

type DawBrowserRowButtonProps = ComponentProps<'button'> & {
    descriptionId: string | undefined;
    isSinglePress?: boolean;
};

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
export const DawBrowserRowButton = ({
    descriptionId,
    isSinglePress,
    onDragStart,
    className,
    'aria-describedby': _tooltipDescription,
    children,
    ...props
}: DawBrowserRowButtonProps): ReactElement => {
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

type RowLinkProps = ComponentProps<'a'> & { href: string; describedBy: string };

/** The row's link to another site. It drops the tooltip's description, as the row's button does. */
const RowLink = ({
    href,
    describedBy,
    'aria-describedby': _tooltipDescription,
    children,
    ...props
}: RowLinkProps): ReactElement => (
    <a {...props} href={href} target="_blank" rel="noopener noreferrer" aria-describedby={describedBy}>
        {children}
    </a>
);

/** The row's tooltip. It stays open through the scroll that keyboard focus on a row out of view causes. */
export const DawBrowserRowTooltip = ({ text, children }: { text: string; children: ReactElement }): ReactElement => {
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

/** A flat browser row: the glyph, the name, and the count or a mark at the right edge. */
export const DawBrowserRow = ({
    icon,
    glyphTone,
    label,
    description,
    count,
    status,
    routeId,
    hasTooltip = true,
    isQuiet,
    isDimmed,
    isPressed,
    isExpanded,
    accessibleName,
    hoverMark,
    endMark,
    endMarkControl,
    onDragStart,
    isSinglePress,
    onClick,
}: DawBrowserRowProps): ReactElement => {
    const labelId = useId();
    const countId = useId();
    const descriptionId = useId();
    const visibleNameIds = count === undefined ? labelId : `${labelId} ${countId}`;
    const look = { isQuiet, isDimmed, isPressed, status };

    let row = (
        <DawBrowserRowButton
            descriptionId={description === undefined ? undefined : descriptionId}
            data-route-id={routeId}
            aria-label={accessibleName}
            aria-labelledby={accessibleName === undefined ? visibleNameIds : undefined}
            aria-pressed={isPressed}
            aria-expanded={isExpanded}
            className={rowClassName(look)}
            isSinglePress={isSinglePress}
            onDragStart={onDragStart}
            onClick={onClick}
        >
            <RowContent
                icon={icon}
                glyphTone={glyphTone}
                label={label}
                labelId={labelId}
                labelClassName={nameClassName(look)}
                status={status}
                description={description}
                descriptionId={descriptionId}
            >
                <RowEnd
                    count={count}
                    countId={countId}
                    hoverMark={hoverMark}
                    endMark={endMark}
                    isEndMarkCovered={endMarkControl !== undefined}
                />
            </RowContent>
        </DawBrowserRowButton>
    );

    if (hasTooltip && description !== undefined) {
        row = <DawBrowserRowTooltip text={description}>{row}</DawBrowserRowTooltip>;
    }
    if (endMarkControl !== undefined) {
        row = <RowWithControl control={endMarkControl}>{row}</RowWithControl>;
    }
    return row;
};

type DawBrowserLinkRowProps = ClosedProps<{
    label: string;
    /** The accessible description. The tooltip shows it after the label, since the name may truncate. */
    description: string;
    href: string;
    additionalDescriptionId?: string;
}>;

/** The same row, without a glyph, as a link that opens another site. */
export const DawBrowserLinkRow = ({
    label,
    description,
    href,
    additionalDescriptionId,
}: DawBrowserLinkRowProps): ReactElement => {
    const labelId = useId();
    const descriptionId = useId();
    const describedBy =
        additionalDescriptionId === undefined ? descriptionId : `${descriptionId} ${additionalDescriptionId}`;

    return (
        <DawBrowserRowTooltip text={`${label}: ${description}`}>
            <RowLink href={href} describedBy={describedBy} aria-labelledby={labelId} className={rowClassName({})}>
                <RowContent
                    label={label}
                    labelId={labelId}
                    labelClassName={nameClassName({})}
                    description={description}
                    descriptionId={descriptionId}
                >
                    <RowEnd endMark={ExternalLink} />
                </RowContent>
            </RowLink>
        </DawBrowserRowTooltip>
    );
};
