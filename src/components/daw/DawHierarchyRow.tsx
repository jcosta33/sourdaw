import { type HTMLAttributes, type ReactElement, type ReactNode } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { Row } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

import { PICK_ONE_ROW_CLASS_NAMES } from './rowState';

type DawHierarchyRowProps = ClosedProps<HTMLAttributes<HTMLElement>> & {
    as?: 'button' | 'div';
    title: ReactNode;
    startSlot?: ReactNode;
    endSlot?: ReactNode;
    depth?: number;
    indentStep?: number;
    active?: boolean;
    /** Height in pixels. */
    height?: number;
};

export const DawHierarchyRow = ({
    as = 'button',
    title,
    startSlot,
    endSlot,
    depth = 0,
    indentStep = 12,
    active = false,
    height,
    ...props
}: DawHierarchyRowProps): ReactElement => {
    const classNames = cn(
        'relative w-full shrink-0 rounded-sm border-b border-border-soft px-1 py-0 text-left transition-colors',
        active
            ? PICK_ONE_ROW_CLASS_NAMES.selected
            : 'bg-surface-tray text-muted-foreground hover:bg-surface-base hover:text-foreground'
    );
    const style = { paddingLeft: `${depth * indentStep + 4}px`, height };
    const content = (
        <>
            {startSlot}
            <span className="min-w-0 flex-1 truncate text-caption font-semibold tracking-wider uppercase select-none">
                {title}
            </span>
            {endSlot}
        </>
    );

    if (as === 'div') {
        return (
            <Row gap={1} {...props} className={classNames} style={style}>
                {content}
            </Row>
        );
    }

    return (
        <Row as="button" type="button" gap={1} {...props} className={classNames} style={style}>
            {content}
        </Row>
    );
};
