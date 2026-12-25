import { type ReactElement, type ReactNode } from 'react';

import { Row } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

import {
    FOCUS_ROW_CLASS_NAME,
    hoverRowClassName,
    ROW_SELECTION_CLASS_NAMES,
    type RowChoice,
    type RowSelection,
} from './rowState';

type DawUtilityListRowProps = RowChoice & {
    title: ReactNode;
    subtitle?: ReactNode;
    startSlot?: ReactNode;
    endSlot?: ReactNode;
    onPress?: () => void;
    dimmed?: boolean;
    titleClassName?: string;
    subtitleClassName?: string;
    className?: string;
};

type ListRowLook = {
    selection: RowSelection;
    active: boolean;
    pressable: boolean;
    dimmed: boolean;
};

// The row's surface: its idle or chosen face, the hover of a pressable row that is not chosen, and the dim.
const listRowClassName = ({ selection, active, pressable, dimmed }: ListRowLook, className?: string): string =>
    cn(
        'mx-1 my-px w-[calc(100%-0.5rem)] rounded-sm px-2 py-1.5 text-left transition-colors',
        ROW_SELECTION_CLASS_NAMES[selection].idle,
        pressable && !active ? hoverRowClassName(selection) : '',
        active ? ROW_SELECTION_CLASS_NAMES[selection].selected : '',
        FOCUS_ROW_CLASS_NAME,
        dimmed ? 'opacity-40' : '',
        className
    );

export const DawUtilityListRow = ({
    selection = 'none',
    title,
    subtitle,
    startSlot,
    endSlot,
    onPress,
    active = false,
    dimmed = false,
    className,
    titleClassName,
    subtitleClassName,
}: DawUtilityListRowProps): ReactElement => {
    const content = (
        <>
            {startSlot ? <div className="shrink-0">{startSlot}</div> : null}
            <div className="min-w-0 flex-1">
                <div className={cn('truncate text-caption', active ? 'font-medium' : '', titleClassName)}>{title}</div>
                {subtitle ? (
                    <div className={cn('text-caption text-text-tertiary', subtitleClassName)}>{subtitle}</div>
                ) : null}
            </div>
            {endSlot ? <div className="shrink-0">{endSlot}</div> : null}
        </>
    );

    const sharedClassName = listRowClassName({ selection, active, pressable: Boolean(onPress), dimmed }, className);

    if (onPress) {
        return (
            <Row as="button" type="button" gap={2} className={sharedClassName} onClick={onPress}>
                {content}
            </Row>
        );
    }

    return (
        <Row gap={2} className={sharedClassName}>
            {content}
        </Row>
    );
};
