import { type HTMLAttributes, type ReactElement } from 'react';

import { cn } from '#/utils/Styles/cn';

type SearchSummaryProps = HTMLAttributes<HTMLDivElement> & {
    count: number;
    query: string;
};

export const SearchSummary = ({ count, query, className, ...props }: SearchSummaryProps): ReactElement | null => {
    if (count === 0) {
        return null;
    }

    return (
        <div
            className={cn(
                'py-0.5 px-1 text-[11px] leading-[1.3] wrap-anywhere text-[var(--color-browser-row-meta)]',
                className
            )}
            {...props}
        >
            {count} result{count !== 1 ? 's' : ''} for &quot;{query}&quot;
        </div>
    );
};
