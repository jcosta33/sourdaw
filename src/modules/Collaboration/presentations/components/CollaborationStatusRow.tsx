import { type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

import { type CollaborationStatusDot } from '../helpers/collaborationPanelModel';

type CollaborationStatusRowProps = {
    dot: CollaborationStatusDot;
    title: string;
    subtitle: string | null;
};

const DOT_CLASS_NAMES: Record<CollaborationStatusDot, string> = {
    live: 'collab-st-live',
    open: 'collab-st-open',
    work: 'collab-st-work',
    bad: 'collab-st-bad',
    none: 'collab-st-none',
};

export const CollaborationStatusRow = ({ dot, title, subtitle }: CollaborationStatusRowProps): ReactElement => (
    <div className="px-4 pb-3">
        <p
            role="status"
            aria-live="polite"
            className={cn('collab-st text-sm leading-[18px] font-normal text-text-primary', DOT_CLASS_NAMES[dot])}
        >
            {title}
        </p>
        {subtitle !== null ? (
            <p className="mt-0.5 pl-[15px] text-[11px] leading-[15px] text-pretty text-text-tertiary">{subtitle}</p>
        ) : null}
    </div>
);
