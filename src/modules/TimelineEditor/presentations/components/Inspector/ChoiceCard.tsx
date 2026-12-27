import { type HTMLAttributes, type ReactElement } from 'react';

import {
    CHOICE_HOVER_CLASS_NAME,
    MULTI_SELECT_ROW_CLASS_NAMES,
    PICK_ONE_ROW_CLASS_NAMES,
} from '#/components/daw/rowState';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

// `plain` is a card that is never chosen. `pick-one` is one card of a list where exactly one is chosen: the chosen
// card is bright and announced as current, and the rest are dimmed.
type ChoiceCardSelection = 'plain' | 'pick-one';

type ChoiceCardProps = HTMLAttributes<HTMLDivElement> & {
    selected?: boolean;
    interactive?: boolean;
    selection?: ChoiceCardSelection;
};

// A chosen card lies flat with the same fill as a chosen row. Only a pick-one card dims its unchosen siblings.
const chosenClassName = (selection: ChoiceCardSelection): string =>
    selection === 'pick-one' ? PICK_ONE_ROW_CLASS_NAMES.selected : MULTI_SELECT_ROW_CLASS_NAMES.selected;

const idleClassName = (selection: ChoiceCardSelection): string =>
    selection === 'pick-one' ? PICK_ONE_ROW_CLASS_NAMES.idle : '';

const idleHoverClassName = (selection: ChoiceCardSelection): string =>
    selection === 'pick-one' ? CHOICE_HOVER_CLASS_NAME : 'hover:bg-surface-raised';

export const ChoiceCard = ({
    selected = false,
    interactive = true,
    selection = 'plain',
    className,
    children,
    ...props
}: ChoiceCardProps): ReactElement => {
    const isChosen = selection === 'pick-one' && selected;

    return (
        <div
            aria-current={isChosen ? 'true' : undefined}
            className={cn(
                'rounded-md transition-colors',
                // The chosen card has no border: its pixel is padding, so it keeps the idle card's size.
                selected
                    ? cn(chosenClassName(selection), 'p-[9px]', FORCED_EDGE_CLASS_NAME)
                    : cn('border border-border/50 bg-surface-base p-2 shadow-none', idleClassName(selection)),
                interactive ? 'cursor-pointer' : '',
                interactive && !selected ? idleHoverClassName(selection) : '',
                className
            )}
            {...props}
        >
            {children}
        </div>
    );
};
