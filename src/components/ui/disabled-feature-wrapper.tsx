/**
 * DisabledFeatureWrapper — wraps children with a disabled state and tooltip
 * when a platform feature is unavailable.
 *
 * `children` receives the disabled flag so the wrapped control renders itself
 * disabled. When `disabled` is true, pointer events are disabled and the
 * control is wrapped in a tooltip that explains why the feature is unavailable.
 * The control keeps its own unavailable styling; the wrapper does not fade it.
 *
 * When `disabled` is false, children render normally with no wrapper overhead.
 */

import { type ReactNode } from 'react';

import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '#/components/ui/tooltip';

type DisabledFeatureWrapperProps = {
    /** Whether the feature is unavailable */
    readonly disabled: boolean;
    /** Explanation shown in the tooltip when disabled */
    readonly reason: string;
    /** Renders the wrapped control, disabled when the feature is unavailable */
    readonly children: (disabled: boolean) => ReactNode;
    /** Optional extra class names on the wrapper span */
    readonly className?: string;
};

export function DisabledFeatureWrapper({
    disabled,
    reason,
    children,
    className,
}: DisabledFeatureWrapperProps): ReactNode {
    if (!disabled) {
        return children(false);
    }

    return (
        <TooltipProvider delayDuration={400}>
            <Tooltip>
                <TooltipTrigger asChild>
                    <span className={`inline-flex cursor-not-allowed ${className ?? ''}`}>
                        <span className="pointer-events-none">{children(true)}</span>
                    </span>
                </TooltipTrigger>
                <TooltipContent side="top">{reason}</TooltipContent>
            </Tooltip>
        </TooltipProvider>
    );
}
