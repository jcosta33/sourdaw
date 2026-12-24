import { type HTMLAttributes, type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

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
                'rounded-md p-2 transition-colors',
                selected
                    ? 'border border-transparent bg-choice-fill daw-forced-on'
                    : 'border border-border/50 bg-surface-base shadow-none',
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
