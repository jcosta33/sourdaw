import { type ComponentProps, type ReactElement } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { cn } from '#/utils/Styles/cn';

import { Button } from './button';

type SwitchProps = ClosedProps<
    Omit<ComponentProps<'button'>, 'aria-checked' | 'children' | 'onClick' | 'role' | 'type'>
> & {
    checked: boolean;
    onCheckedChange: (checked: boolean) => void;
};

/** An on/off control: a copper cap sliding in a recess, which uncovers a lit bulb when on. */
export function Switch({ checked, onCheckedChange, ...props }: SwitchProps): ReactElement {
    return (
        <Button
            variant="bare"
            size="bare"
            type="button"
            role="switch"
            aria-checked={checked}
            onClick={() => onCheckedChange(!checked)}
            {...props}
            // After the spread, which may carry an explicit `className={undefined}`.
            className={cn(
                'relative h-5 w-9 rounded-full daw-recess bg-switch-floor',
                // Painted before the cap, so the cap covers it until it has slid away.
                checked &&
                    'before:absolute before:top-2 before:left-[7px] before:size-1 before:rounded-full before:daw-bulb',
                // Forced colours drop the recess. An outline of its own leaves the focus outline free.
                'forced-colors:after:absolute forced-colors:after:inset-0 forced-colors:after:rounded-[inherit] forced-colors:after:border forced-colors:after:border-[CanvasText]',
                // A switch that can't be used still shows what is set, so it keeps its strength: the cap lies flat and a
                // lit bulb loses its halo.
                'disabled:opacity-100 disabled:[--lamp-glow:0%] disabled:forced-colors:after:border-[GrayText]'
            )}
        >
            <span
                aria-hidden="true"
                className={cn(
                    'daw-cap absolute top-0.5 left-0.5 size-4 rounded-full transition-transform duration-fast motion-reduce:transition-none',
                    // Forced colours drop the gradients, so the line is drawn again as a fill.
                    'forced-colors:bg-[Canvas] forced-colors:after:absolute forced-colors:after:inset-y-0 forced-colors:after:left-1/2 forced-colors:after:w-px forced-colors:after:bg-[CanvasText]',
                    'in-disabled:shadow-none in-disabled:forced-colors:border-[GrayText] in-disabled:forced-colors:after:bg-[GrayText]',
                    checked && 'translate-x-4'
                )}
            />
        </Button>
    );
}
