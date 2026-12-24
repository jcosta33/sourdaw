import { type ComponentProps, type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

import { Button } from './button';

type SwitchProps = Omit<
    ComponentProps<'button'>,
    'aria-checked' | 'children' | 'className' | 'onClick' | 'role' | 'style' | 'type'
> & {
    checked: boolean;
    onCheckedChange: (checked: boolean) => void;
};

/** An on/off control: a piece of the sheet sliding in a black inlay, which the light under it fills when on. */
export function Switch({ checked, onCheckedChange, ...props }: SwitchProps): ReactElement {
    return (
        <Button
            variant="bare"
            size="bare"
            type="button"
            role="switch"
            aria-checked={checked}
            className={cn('relative h-5 w-9 rounded-full', checked ? 'daw-key-on-line' : 'daw-readout-well')}
            onClick={() => onCheckedChange(!checked)}
            {...props}
        >
            <span
                aria-hidden="true"
                className={cn(
                    'absolute top-px left-px size-4 rounded-full transition-transform duration-fast',
                    'border-t border-t-[var(--color-switch-edge)] [background:linear-gradient(180deg,var(--surface-plate-top),var(--surface-base))]',
                    // On, the track has no border, so the part is set in by the pixel one would take.
                    checked && 'top-[2px] left-[2px] translate-x-4'
                )}
            />
        </Button>
    );
}
