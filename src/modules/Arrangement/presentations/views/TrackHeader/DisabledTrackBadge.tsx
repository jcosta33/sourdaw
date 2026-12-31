import { type ReactElement } from 'react';

import { PowerOff } from 'lucide-react';

/** Marks a disabled track beside its name, which is dimmed as well. */
export const DisabledTrackBadge = ({ disabled }: { disabled: boolean }): ReactElement | null => {
    if (!disabled) {
        return null;
    }
    return (
        <span title="Disabled" data-disabled-mark="" className="flex shrink-0 text-text-secondary">
            <PowerOff className="size-3" aria-hidden="true" />
            <span className="sr-only">Disabled</span>
        </span>
    );
};
