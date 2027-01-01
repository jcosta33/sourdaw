/**
 * DisabledFeatureWrapper — wraps children with a disabled state and tooltip
 * when a platform feature is unavailable.
 *
 * Keeps the wrapper element tree identical whether `disabled` is true or
 * false so toggling `disabled` never unmounts or remounts the wrapped
 * control, preserving DOM identity and focus. When `disabled` is true,
 * pointer events are disabled and hovering or focusing reveals a tooltip
 * explaining why the feature is unavailable.
 */

import { type ReactNode, useState } from 'react';

import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';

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
    const [isOpen, setIsOpen] = useState(false);
    const outerClassName = cn(disabled ? 'inline-flex cursor-not-allowed' : 'contents', disabled && className);

    return (
        <TooltipProvider delayDuration={400}>
            <Tooltip open={disabled && isOpen} onOpenChange={(nextOpen) => setIsOpen(disabled && nextOpen)}>
                <TooltipTrigger asChild>
                    <span className={outerClassName}>
                        <span className={disabled ? 'pointer-events-none' : 'contents'}>{children(disabled)}</span>
                    </span>
                </TooltipTrigger>
                {disabled ? <TooltipContent side="top">{reason}</TooltipContent> : null}
            </Tooltip>
        </TooltipProvider>
    );
}
