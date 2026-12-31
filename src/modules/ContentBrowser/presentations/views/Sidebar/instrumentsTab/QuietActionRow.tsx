import { type ReactElement } from 'react';

import { type LucideIcon } from 'lucide-react';

import { DawBrowserRow } from '#/components/daw/DawBrowserRow';

type QuietActionRowProps = {
    icon: LucideIcon;
    label: string;
    /** What the action does, for a screen reader. */
    description: string;
    /** Replaces the visible label as the accessible name, when the action needs more context. */
    accessibleName?: string;
    onClick: () => void;
};

/** An action under the list: the list's row with a quieter name and no tooltip. */
export const QuietActionRow = (props: QuietActionRowProps): ReactElement => (
    <DawBrowserRow {...props} isQuiet hasTooltip={false} />
);
