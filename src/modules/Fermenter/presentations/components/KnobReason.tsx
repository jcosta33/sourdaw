import { type ReactElement, type ReactNode, useState } from 'react';

import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '#/components/ui/tooltip';

type KnobReasonProps = {
    /** Why the knob has no effect now; nothing while it has one. */
    reason: string | undefined;
    /** The knob, which also takes the reason as its `title`, for the pointer and screen readers. */
    children: ReactNode;
};

/**
 * Shows the reason while the knob has keyboard focus, which a `title` does not do. The tree is the same
 * with and without a reason, so a focused knob stays where it is when the reason comes or goes.
 */
export const KnobReason = ({ reason, children }: KnobReasonProps): ReactElement => {
    const [focused, setFocused] = useState(false);

    return (
        <TooltipProvider>
            <Tooltip open={focused && reason !== undefined} onOpenChange={setFocused}>
                <TooltipTrigger asChild>
                    <div
                        onFocus={(event) => setFocused(event.target.matches(':focus-visible'))}
                        onBlur={() => setFocused(false)}
                    >
                        {children}
                    </div>
                </TooltipTrigger>
                <TooltipContent side="top">{reason}</TooltipContent>
            </Tooltip>
        </TooltipProvider>
    );
};
