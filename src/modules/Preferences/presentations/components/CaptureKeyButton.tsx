import { type ComponentProps, type ReactElement } from 'react';

import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

type CaptureKeyButtonProps = ComponentProps<'button'> & {
    listening?: boolean;
};

const KEY_CLASS_NAME = 'rounded border border-border bg-surface-overlay font-mono';

export const CaptureKeyButton = ({
    listening = false,
    className,
    children,
    ...props
}: CaptureKeyButtonProps): ReactElement => (
    <Button
        variant="bare"
        size="bare"
        type="button"
        className={cn(
            'text-foreground transition-colors',
            KEY_CLASS_NAME,
            listening && 'text-lit animate-pulse',
            listening && 'border-lit bg-lit/10',
            className
        )}
        {...props}
    >
        {children}
    </Button>
);
