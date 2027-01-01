import { type ReactElement, type ReactNode } from 'react';

import { Stack } from '#/components/layout';
import { cn } from '#/utils/Styles/cn';

type InspectorBodyProps = {
    className?: string;
    children: ReactNode;
};

/**
 * The padding and the gap between blocks that every inspector view shares. The plate's 1px border
 * makes up the rest of the 14px and 12px between its outer edge and the content.
 */
export const InspectorBody = ({ className, children }: InspectorBodyProps): ReactElement => (
    <Stack className={cn('gap-4.5 px-[11px] py-[13px]', className)}>{children}</Stack>
);
