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

// A section is flat: the dialog's own padding sets the shared left edge, and the gap between sections
// and the padding inside them follow the mockup. Only the warm tone changes anything, its title colour.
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
    <section className={cn('shrink-0', className)} {...props}>
        {title || detail || actions ? (
            <Row justify="between" gap={3} className="py-2">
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
        <div className={cn('py-2', bodyClassName)}>{children}</div>
    </section>
);
