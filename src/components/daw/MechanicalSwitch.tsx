import { type ReactElement } from 'react';

import { type ClosedProps } from '#/components/closedProps';
import { cn } from '#/utils/Styles/cn';

type MechanicalSwitchProps = ClosedProps<{
    checked: boolean;
    onChange: (checked: boolean) => void;
    label?: string;
    size?: 'sm' | 'md' | 'lg';
}>;

/**
 * MechanicalSwitch
 *
 * A piece of the sheet raised in a black inlay. On, it sits up and the light under the key fills the
 * inlay below it; off, it sits down and the inlay is dark.
 */
export function MechanicalSwitch({ checked, onChange, label, size = 'md' }: MechanicalSwitchProps): ReactElement {
    const sizeConfig = {
        sm: 'w-4 h-7',
        md: 'w-6 h-10',
        lg: 'w-8 h-12',
    };

    return (
        <div className="flex flex-col items-center gap-1.5">
            <button
                type="button"
                role="switch"
                aria-checked={checked}
                onClick={() => onChange(!checked)}
                className={cn(
                    'relative overflow-hidden rounded-sm',
                    checked ? 'daw-key-on-line' : 'daw-readout-well',
                    'focus:outline-none focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-border-focus',
                    sizeConfig[size]
                )}
            >
                <div
                    className={cn(
                        'absolute h-[62%] rounded-micro',
                        'border-t border-t-[var(--color-switch-edge)] [background:linear-gradient(180deg,var(--surface-plate-top),var(--surface-base))]',
                        // On, the track has no border, so the part is set in by the pixel one would take.
                        checked ? 'inset-x-[2px] top-[6px]' : 'inset-x-[1px] bottom-[1px]'
                    )}
                />
            </button>
            {label ? (
                <span className="text-[11px] leading-[13.5px] font-medium uppercase text-text-secondary">{label}</span>
            ) : null}
        </div>
    );
}
