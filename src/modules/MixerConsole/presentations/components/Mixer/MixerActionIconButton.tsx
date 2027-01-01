import { type ButtonHTMLAttributes, type ReactElement } from 'react';

import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

type MixerActionIconButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
    tone?: 'toggle' | 'destructive';
    active?: boolean;
};

export const MixerActionIconButton = ({
    tone = 'toggle',
    active = false,
    className,
    children,
    type = 'button',
    ...props
}: MixerActionIconButtonProps): ReactElement => {
    let toneClass = 'text-muted-foreground hover:bg-destructive/80 hover:text-destructive-foreground';
    if (tone === 'toggle') {
        toneClass = active
            ? 'text-state-success hover:bg-surface-raised'
            : 'text-muted-foreground/60 hover:bg-surface-raised';
    }
    return (
        <Button
            variant="bare"
            size="bare"
            type={type}
            className={cn(
                'flex size-4 shrink-0 items-center justify-center rounded border border-border-hairline bg-surface-inset text-[9px]',
                toneClass,
                className
            )}
            {...props}
        >
            {children}
        </Button>
    );
};
