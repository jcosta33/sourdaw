import { type ComponentProps, type ReactElement, useId } from 'react';

import { LED } from '#/components/daw/LED';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

export type InsertRowProps = Omit<ComponentProps<'button'>, 'children' | 'type'> & {
    name: string;
    label: string;
    /** What the row is, read out where its name does not say. */
    kind?: string;
    bypassed: boolean;
};

/** One insert of a mixer strip: its lamp, then its name. */
export const InsertRow = ({ name, label, kind, bypassed, className, ...props }: InsertRowProps): ReactElement => {
    const kindId = useId();
    const stateId = useId();
    const descriptionIds = [kind ? kindId : null, bypassed ? stateId : null].filter((id) => id !== null);
    return (
        <Button
            variant="bare"
            size="bare"
            type="button"
            aria-label={label}
            aria-describedby={descriptionIds.length > 0 ? descriptionIds.join(' ') : undefined}
            className={cn(
                'h-5 w-full justify-start gap-[7px] text-left text-[11px] leading-[14px] font-normal',
                'focus-visible:ring-0 focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring focus-visible:outline-solid',
                bypassed ? 'text-choice-idle' : 'text-text-primary',
                className
            )}
            {...props}
        >
            <span className="flex translate-y-px">
                <LED on={!bypassed} variant="mint" size="sm" />
            </span>
            <span className="min-w-0 truncate">{name}</span>
            {kind ? (
                <span id={kindId} hidden>
                    {kind}
                </span>
            ) : null}
            {bypassed ? (
                <span id={stateId} hidden>
                    Bypassed
                </span>
            ) : null}
        </Button>
    );
};
