import { type HTMLAttributes, type ReactElement } from 'react';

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

const textClassName = (selection: ChoiceCardSelection, selected: boolean): string => {
    if (selection === 'plain') {
        return selected ? 'text-foreground' : '';
    }
    return selected ? 'text-choice' : 'text-choice-idle';
};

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
                    ? cn('daw-recess daw-forced-on p-[9px]', FORCED_EDGE_CLASS_NAME)
                    : 'border border-border/50 bg-surface-base p-2 shadow-none',
                textClassName(selection, selected),
                interactive ? 'cursor-pointer' : '',
                interactive && !selected ? 'hover:bg-surface-raised' : '',
                className
            )}
            {...props}
        >
            {children}
        </div>
    );
};
