import { type HTMLAttributes, type ReactElement, type ReactNode } from 'react';

import { Row } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

import { DawEyebrowLabel } from './DawEyebrowLabel';

type DawDialogSectionProps = HTMLAttributes<HTMLElement> & {
    title?: ReactNode;
    detail?: ReactNode;
    actions?: ReactNode;
    bodyClassName?: string;
    tone?: 'neutral' | 'warm';
};

const TONE_CLASS_NAMES: Record<NonNullable<DawDialogSectionProps['tone']>, string> = {
    neutral: 'border-transparent bg-bg-recess shadow-elevation-inset',
    warm: 'border-lit/25 bg-bg-recess shadow-elevation-inset',
};

const HEADER_TONE_CLASS_NAMES: Record<NonNullable<DawDialogSectionProps['tone']>, string> = {
    neutral: 'border-border-soft',
    warm: 'border-lit/25',
};

const TITLE_TONE_CLASS_NAMES: Record<NonNullable<DawDialogSectionProps['tone']>, string> = {
    neutral: 'text-foreground',
    warm: 'text-lit',
};

export const DawDialogSection = ({
    title,
    detail,
    actions,
    tone = 'neutral',
    className,
    bodyClassName,
    children,
    ...props
}: DawDialogSectionProps): ReactElement => (
    <section className={cn('shrink-0 overflow-hidden rounded-lg border', TONE_CLASS_NAMES[tone], className)} {...props}>
        {title || detail || actions ? (
            <Row justify="between" gap={3} className={cn('border-b px-3 py-2.5', HEADER_TONE_CLASS_NAMES[tone])}>
                <div className="min-w-0">
                    {title ? (
                        <DawEyebrowLabel size="sm" className={TITLE_TONE_CLASS_NAMES[tone]}>
                            {title}
                        </DawEyebrowLabel>
                    ) : null}
                    {detail ? <div className="mt-0.5 text-caption text-text-tertiary">{detail}</div> : null}
                </div>
                {actions ? <div className="shrink-0">{actions}</div> : null}
            </Row>
        ) : null}
        <div className={cn('px-3 py-3', bodyClassName)}>{children}</div>
    </section>
);
