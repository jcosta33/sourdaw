import { type ComponentProps, type ReactElement } from 'react';

import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

type CaptureKeyButtonProps = ComponentProps<'button'> & {
    listening?: boolean;
    /** A well like the fields beside it, where the button holds a value rather than standing as a key. */
    recessed?: boolean;
};

const KEY_CLASS_NAME = 'rounded border border-border bg-surface-overlay font-mono';
const WELL_CLASS_NAME = cn('rounded-sm daw-recess hover:bg-accent', FORCED_EDGE_CLASS_NAME);

export const CaptureKeyButton = ({
    listening = false,
    recessed = false,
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
            recessed ? WELL_CLASS_NAME : KEY_CLASS_NAME,
            listening && 'text-lit animate-pulse',
            listening && !recessed && 'border-lit bg-lit/10',
            className
        )}
        {...props}
    >
        {children}
    </Button>
);
