import { type ReactElement } from 'react';

import { EyeOff } from 'lucide-react';

/** Marks a hidden track's row, which `main.css` dims while the session shows hidden tracks. */
export function getHiddenTrackRowClass(hidden: boolean): string {
    return hidden ? 'track-row-hidden' : '';
}

/** Marks a hidden track while the session shows hidden tracks, so it can be found and shown again. */
export const HiddenTrackBadge = ({ hidden }: { hidden: boolean }): ReactElement | null => {
    if (!hidden) {
        return null;
    }
    return (
        <span data-testid="track-hidden-badge" title="Hidden" className="flex shrink-0 text-text-tertiary">
            <EyeOff className="size-3" aria-hidden="true" />
            <span className="sr-only">Hidden</span>
        </span>
    );
};
