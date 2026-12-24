import { type ReactElement, type ReactNode } from 'react';

import { DawPluginSectionCard } from '#/components/daw/DawPluginSectionCard';

export const ControlCard = ({
    title,
    detail,
    children,
}: {
    title: string;
    detail?: string | null;
    children: ReactNode;
}): ReactElement => (
    <DawPluginSectionCard
        aria-label={title}
        className="gluten-window min-w-0"
        title={title}
        titleClassName="text-[var(--color-accent-lavender)]/68"
    >
        {detail ? <p className="wrap-anywhere text-compact leading-snug text-muted-foreground">{detail}</p> : null}
        {children}
    </DawPluginSectionCard>
);
