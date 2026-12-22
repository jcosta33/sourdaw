import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

type MechanicalSwitchProps = {
    checked: boolean;
    onChange: (checked: boolean) => void;
    className?: string;
    label?: string;
    size?: 'sm' | 'md' | 'lg';
};

/**
 * MechanicalSwitch
 *
 * A rocker set into a well. On, the rocker sits up and a short line lights above it; off, it sits down
 * and the line is dark.
 */
export function MechanicalSwitch({
    checked,
    onChange,
    className,
    label,
    size = 'md',
}: MechanicalSwitchProps): ReactElement {
    const sizeConfig = {
        sm: 'w-4 h-7',
        md: 'w-6 h-10',
        lg: 'w-8 h-12',
    };

    return (
        <div className={cn('flex flex-col items-center gap-1.5', className)}>
            <button
                type="button"
                role="switch"
                aria-checked={checked}
                onClick={() => onChange(!checked)}
                className={cn(
                    'daw-inset-surface relative overflow-hidden rounded-sm',
                    'focus:outline-none focus-visible:ring-1 focus-visible:ring-border-focus',
                    sizeConfig[size]
                )}
            >
                <div
                    className={cn(
                        'daw-cap absolute inset-x-[1px] h-[62%] rounded-micro',
                        checked ? 'top-[5px]' : 'bottom-[1px]'
                    )}
                />
                <div
                    className={cn(
                        'absolute top-[2px] left-1/2 h-0.5 w-1.5 -translate-x-1/2 rounded-full transition-[background-color] duration-fast',
                        checked ? 'bg-lit' : 'bg-border-soft'
                    )}
                />
            </button>
            {label ? (
                <span className="text-[11px] leading-[13.5px] font-medium uppercase text-text-secondary">{label}</span>
            ) : null}
        </div>
    );
}
