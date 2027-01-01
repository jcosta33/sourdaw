import { type ButtonHTMLAttributes, type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

type DawSwatchButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'color'> & {
    color: string;
    active?: boolean;
    size?: 'sm' | 'md';
};

export const DawSwatchButton = ({
    color,
    active = false,
    size = 'sm',
    className,
    type = 'button',
    ...props
}: DawSwatchButtonProps): ReactElement => (
    <button
        type={type}
        aria-pressed={active}
        className={cn(
            'rounded-full border border-white/14 transition-all',
            size === 'sm' ? 'size-3.5' : 'size-4.5',
            active
                ? 'ring-2 ring-swatch-ring ring-offset-1 ring-offset-(--surface-plate-top)'
                : 'hover:ring-1 hover:ring-foreground/30',
            className
        )}
        style={{ backgroundColor: color }}
        {...props}
    />
);
