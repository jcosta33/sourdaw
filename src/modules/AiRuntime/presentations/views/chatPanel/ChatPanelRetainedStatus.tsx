import { type ReactElement } from 'react';

export function ChatPanelRetainedStatus({ message }: { message: string | null }): ReactElement | null {
    if (message === null) {
        return null;
    }
    return (
        <p
            role="status"
            aria-live="polite"
            aria-atomic="true"
            className="shrink-0 border-b border-border/50 bg-surface-inset px-4 py-2 text-xs text-muted-foreground"
        >
            {message}
        </p>
    );
}
