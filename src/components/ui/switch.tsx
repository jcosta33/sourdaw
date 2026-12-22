import { type ComponentProps, type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

import { Button } from './button';

type SwitchProps = Omit<ComponentProps<'button'>, 'aria-checked' | 'children' | 'onClick' | 'role' | 'type'> & {
    checked: boolean;
    onCheckedChange: (checked: boolean) => void;
};

/** An on/off control: a metal thumb sliding in a recessed track, with a lit line in the track when on. */
export function Switch({ checked, onCheckedChange, className, ...props }: SwitchProps): ReactElement {
    return (
        <Button
            variant="bare"
            size="bare"
            type="button"
            role="switch"
            aria-checked={checked}
            className={cn('daw-inset-surface relative h-5 w-9 rounded-full', className)}
            onClick={() => onCheckedChange(!checked)}
            {...props}
        >
            <span
                aria-hidden="true"
                className={cn(
                    'absolute top-1/2 left-[5px] h-0.5 w-2 -translate-y-1/2 rounded-full',
                    checked && 'bg-lit'
                )}
            />
            <span
                aria-hidden="true"
                className={cn(
                    'daw-cap absolute top-px left-px size-4 rounded-full transition-transform duration-fast',
                    checked && 'translate-x-4'
                )}
            />
        </Button>
    );
}
