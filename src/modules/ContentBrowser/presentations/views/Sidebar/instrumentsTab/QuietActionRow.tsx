import { type ReactElement } from 'react';

import { type LucideIcon } from 'lucide-react';

import { FOCUS_ROW_CLASS_NAME } from '#/components/daw/rowState';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

type QuietActionRowProps = {
    icon: LucideIcon;
    label: string;
    title?: string;
    /** Replaces the visible label as the accessible name, when the action needs more context. */
    ariaLabel?: string;
    onClick: () => void;
};

/** A 28px action row with no fill at rest: the glyph column, then the label 4px inside the edge. */
export const QuietActionRow = ({ icon: Icon, label, title, ariaLabel, onClick }: QuietActionRowProps): ReactElement => (
    <button
        type="button"
        title={title}
        aria-label={ariaLabel}
        className={cn(
            'flex h-7 w-full items-center gap-2 rounded-[4px] py-0 pr-2 pl-1 text-left text-compact text-text-secondary hover:bg-[var(--color-browser-row-hover)] hover:text-foreground',
            FOCUS_ROW_CLASS_NAME,
            FORCED_EDGE_CLASS_NAME
        )}
        onClick={onClick}
    >
        <Icon className="size-4 shrink-0" strokeWidth={1.2} aria-hidden="true" />
        <span className="truncate">{label}</span>
    </button>
);
