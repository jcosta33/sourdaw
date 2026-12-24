import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

import { STEP_NAME_COLUMN_CLASS_NAME } from './stepRowGeometry';

type StepSequencerRowNameProps = {
    name: string;
    selected: boolean;
    /** With it the name is a button that chooses the row's pad. */
    onSelect?: () => void;
};

export const StepSequencerRowName = ({ name, selected, onSelect }: StepSequencerRowNameProps): ReactElement => {
    const className = cn(
        'h-[19px] w-full truncate rounded-micro px-2 text-left text-xs leading-[19px]',
        selected ? 'bg-choice-fill font-[450] text-choice' : 'text-text-tertiary'
    );

    return (
        // The 2px above and below hide a step scrolled under the names, whose edge and lip reach past its row.
        <span className={cn(STEP_NAME_COLUMN_CLASS_NAME, '-my-0.5 flex py-0.5')}>
            {onSelect ? (
                <button
                    type="button"
                    data-row-name=""
                    title={name}
                    aria-pressed={selected}
                    onClick={onSelect}
                    className={cn(
                        'toaster-row-name cursor-pointer focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring focus-visible:outline-solid',
                        !selected && 'hover:text-text-primary',
                        className
                    )}
                >
                    {name}
                </button>
            ) : (
                <span data-row-name="" title={name} className={className}>
                    {name}
                </span>
            )}
        </span>
    );
};
