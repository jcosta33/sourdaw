import { type HTMLAttributes, type ReactElement, type ReactNode } from 'react';

import { Stack } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

type DawAnalysisRecessProps = HTMLAttributes<HTMLDivElement>;

export const DawAnalysisRecess = ({ className, children, ...props }: DawAnalysisRecessProps): ReactElement => (
    <div
        data-slot="analysis-recess"
        className={cn(
            'daw-screen relative flex min-h-0 items-center justify-center overflow-hidden rounded-sm **:data-screen:shadow-none',
            className
        )}
        {...props}
    >
        {children}
    </div>
);

type DawAnalysisCardProps = Omit<HTMLAttributes<HTMLDivElement>, 'title'> & {
    title: ReactNode;
    recessed?: boolean;
};

export const DawAnalysisCard = ({
    title,
    recessed = true,
    className,
    children,
    ...props
}: DawAnalysisCardProps): ReactElement => (
    <Stack data-slot="analysis-card" className={cn('min-h-0 min-w-0 gap-1.5 px-2.5 py-2', className)} {...props}>
        <h3 className="shrink-0 truncate text-[11px] leading-[15px] text-text-name">{title}</h3>
        {recessed ? (
            <DawAnalysisRecess className="flex-1">{children}</DawAnalysisRecess>
        ) : (
            <Stack gap={1.5} className="min-h-0 flex-1">
                {children}
            </Stack>
        )}
    </Stack>
);
