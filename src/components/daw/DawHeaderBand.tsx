import { type HTMLAttributes, type ReactElement, type ReactNode } from 'react';

import { Row } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

type DawHeaderBandTone = 'muted' | 'strong';
type DawHeaderBandSize = 'compact' | 'default' | 'roomy';
/**
 * `bar` reaches both edges of its panel and carries the dark bottom line.
 * `inPanel` is a heading inside a panel, above its card: no line, and 8px of space below it.
 */
type DawHeaderBandPlacement = 'bar' | 'inPanel';

type DawHeaderBandProps = Omit<HTMLAttributes<HTMLDivElement>, 'title'> & {
    title?: ReactNode;
    actions?: ReactNode;
    startSlot?: ReactNode;
    titleClassName?: string;
    /** Shorthand for `size="compact"`, used only when `size` is absent. */
    compact?: boolean;
    size?: DawHeaderBandSize;
    tone?: DawHeaderBandTone;
    placement?: DawHeaderBandPlacement;
    /** Pins the band to the top of a scrolling container on its own panel fill. */
    sticky?: boolean;
};

const PLACEMENT_CLASS_NAMES: Record<DawHeaderBandPlacement, string> = {
    bar: 'border-b border-shadow-edge',
    inPanel: 'mb-2',
};
const STICKY_CLASS_NAME = 'sticky top-0 z-10 bg-surface-panel';

const TITLE_CLASS_NAMES: Record<DawHeaderBandTone, string> = {
    muted: 'text-caption font-medium text-muted-foreground',
    strong: 'text-xs font-medium text-foreground',
};

const PADDING_CLASS_NAMES: Record<DawHeaderBandSize, string> = {
    compact: 'px-2 py-1',
    default: 'px-3 py-1.5',
    roomy: 'px-4 py-3',
};

const readSize = (size: DawHeaderBandSize | undefined, compact: boolean): DawHeaderBandSize => {
    if (size !== undefined) {
        return size;
    }
    return compact ? 'compact' : 'default';
};

export const DawHeaderBand = ({
    title,
    actions,
    startSlot,
    titleClassName,
    compact = false,
    size,
    tone = 'muted',
    placement = 'bar',
    sticky = false,
    className,
    children,
    ...props
}: DawHeaderBandProps): ReactElement => {
    const paddingClassName = PADDING_CLASS_NAMES[readSize(size, compact)];
    const placementClassName = PLACEMENT_CLASS_NAMES[placement];
    const stickyClassName = sticky ? STICKY_CLASS_NAME : undefined;

    if (title === undefined && actions === undefined && startSlot === undefined) {
        return (
            <div
                data-slot="header-band"
                className={cn(placementClassName, 'min-w-0 shrink-0', stickyClassName, paddingClassName, className)}
                {...props}
            >
                {children}
            </div>
        );
    }

    return (
        <Row
            data-slot="header-band"
            justify="between"
            gap={2}
            shrink={false}
            className={cn(placementClassName, 'min-w-0', stickyClassName, paddingClassName, className)}
            {...props}
        >
            <Row gap={2} className="min-w-0">
                {startSlot}
                {title !== undefined ? (
                    <span className={cn(TITLE_CLASS_NAMES[tone], titleClassName)}>{title}</span>
                ) : null}
                {children}
            </Row>
            {actions}
        </Row>
    );
};
