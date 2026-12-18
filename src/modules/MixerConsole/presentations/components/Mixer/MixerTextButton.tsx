import { type ButtonHTMLAttributes, type ReactElement } from 'react';

import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

type MixerTextButtonProps = ButtonHTMLAttributes<HTMLButtonElement>;

export const MixerTextButton = ({
    className,
    children,
    type = 'button',
    ...props
}: MixerTextButtonProps): ReactElement => (
    <Button
        variant="bare"
        size="bare"
        type={type}
        className={cn('w-full text-[10px] text-muted-foreground hover:text-foreground', className)}
        {...props}
    >
        {children}
    </Button>
);
