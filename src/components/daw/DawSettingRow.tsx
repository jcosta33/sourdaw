import { type ReactElement, type ReactNode } from 'react';

import { DawInfoTip } from '#/components/daw/DawInfoTip';
import { cn } from '#/utils/Styles/cn';

/** Rows that belong together. A hairline stands in the middle of the space between one group and the next. */
export const DawSettingGroup = ({
    className,
    children,
}: {
    /** For a page with height to spare, which shares it out around its groups. */
    className?: string;
    children: ReactNode;
}): ReactElement => (
    <div
        className={cn(
            'flex flex-col gap-4 not-first:mt-[26px] not-first:border-t not-first:border-border not-first:pt-[25px]',
            className
        )}
    >
        {children}
    </div>
);

/**
 * One setting: its name, its control and, under the control, a status where there is one. `info` is a fact
 * behind an icon after the name, and its `id` lets a control be described by it.
 */
export const DawSettingRow = ({
    label,
    info,
    caption,
    children,
}: {
    label: string;
    info?: { id: string; text: string };
    caption?: ReactNode;
    children: ReactNode;
}): ReactElement => (
    <div className="grid grid-cols-[180px_minmax(0,1fr)] items-start gap-x-5 gap-y-1 @max-[640px]:grid-cols-1">
        <div className="flex min-h-[26px] min-w-0 items-center gap-1.5">
            <span className="text-xs leading-[26px] text-text-secondary">{label}</span>
            {info ? (
                <>
                    <DawInfoTip about={label}>{info.text}</DawInfoTip>
                    <span id={info.id} hidden>
                        {info.text}
                    </span>
                </>
            ) : null}
        </div>
        <div className="flex min-h-[26px] min-w-0 items-center gap-2.5">{children}</div>
        {caption ? (
            <div className="col-start-2 text-caption leading-[15px] text-pretty text-text-tertiary @max-[640px]:col-start-1">
                {caption}
            </div>
        ) : null}
    </div>
);
