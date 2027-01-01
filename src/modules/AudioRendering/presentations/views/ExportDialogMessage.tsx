import { type ReactElement, type ReactNode } from 'react';

import { Info, TriangleAlert } from 'lucide-react';

import { Row } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

type ExportMessageTone = 'info' | 'warning' | 'error';

const TONES = {
    info: { Icon: Info, className: 'text-accent-amber' },
    warning: { Icon: TriangleAlert, className: 'text-accent-amber' },
    error: { Icon: TriangleAlert, className: 'text-state-danger' },
} as const;

/** A message above the dialog's foot: a mark that says how serious it is, then the words. */
export const ExportMessage = ({ tone, children }: { tone: ExportMessageTone; children: ReactNode }): ReactElement => {
    const { Icon, className } = TONES[tone];

    return (
        <Row gap={2.5} align="start" className="text-xs leading-4 text-text-secondary">
            <Icon className={cn('size-4 shrink-0', className)} aria-hidden="true" />
            <div className="flex min-w-0 flex-col gap-1">{children}</div>
        </Row>
    );
};
