import { type ComponentProps, type ReactElement, useEffect, useId, useRef, useState } from 'react';

import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';

type DeviceControlReasonProps = {
    /** Why the control is dimmed, or null while it is live. */
    reason: string | null;
    /** Draws the control. It must put the id on the element that takes focus. */
    children: (reasonId: string | undefined) => ReactElement;
};

type ReasonAreaProps = ComponentProps<'div'> & {
    /** Takes a press, and says whether the reason stays with it. */
    keepsReason: (area: HTMLElement) => boolean;
};

/**
 * The tooltip's hover and focus area. It drops the description the tooltip would add to it while open: the
 * control already carries the reason, so a second copy would be read twice. It also withholds the tooltip's
 * close on click for a press that keeps the reason. Preventing the click's default would do that too, but
 * would undo a checkbox's own tick.
 */
const ReasonArea = ({
    'aria-describedby': _tooltipDescription,
    onClick: closeOnClick,
    keepsReason,
    ...areaProps
}: ReasonAreaProps): ReactElement => (
    <div
        {...areaProps}
        role="presentation"
        className="justify-self-center"
        onClick={(event) => {
            if (!keepsReason(event.currentTarget)) {
                closeOnClick?.(event);
            }
        }}
    />
);

type FocusScrollHold = {
    start: () => void;
    release: () => void;
    isHeld: () => boolean;
};

/**
 * Covers the scroll that focusing a control out of view causes, which would close the tooltip. The browser sends
 * that scroll event in the next frame, ahead of the frame callbacks, so a hold ends with the next frame.
 */
const useFocusScrollHold = (): FocusScrollHold => {
    const frameRef = useRef(0);

    const release = (): void => {
        cancelAnimationFrame(frameRef.current);
        frameRef.current = 0;
    };
    const start = (): void => {
        release();
        frameRef.current = requestAnimationFrame(() => {
            frameRef.current = 0;
        });
    };
    const isHeld = (): boolean => frameRef.current !== 0;

    useEffect(
        () => () => {
            cancelAnimationFrame(frameRef.current);
            frameRef.current = 0;
        },
        []
    );

    return { start, release, isHeld };
};

/**
 * Keeps a dimmed control's reason with it: a tooltip on hover, on keyboard focus, on a tap and on any press of
 * a control that refuses input, and the control's description for a screen reader. The same tree serves a live
 * control, so dimming one never remounts it.
 */
export const DeviceControlReason = ({ reason, children }: DeviceControlReasonProps): ReactElement => {
    const reasonId = useId();
    const [isOpen, setIsOpen] = useState(false);
    const pressedWithRef = useRef('');
    const focusScrollHold = useFocusScrollHold();
    // The device window the control stands in, which the tooltip must not reach out of.
    const [reasonNode, setReasonNode] = useState<HTMLSpanElement | null>(null);
    const deviceWindow = reasonNode?.closest('[role="dialog"]') ?? null;

    // Read off the control that carries the reason, so a press on its printed name counts as well.
    const isRefused = (area: HTMLElement): boolean => {
        const control = area.querySelector(`[aria-describedby~="${reasonId}"]`);

        return control !== null && control.matches(':disabled, [aria-disabled="true"]');
    };
    const openIfRefused = (area: HTMLElement): void => {
        if (isRefused(area)) {
            setIsOpen(true);
        }
    };
    // A tooltip never opens for a finger, so a tap keeps the reason of a control that can still be set too.
    const keepsReason = (area: HTMLElement): boolean => {
        focusScrollHold.release();

        if (reason === null || (pressedWithRef.current !== 'touch' && !isRefused(area))) {
            return false;
        }

        setIsOpen(true);
        return true;
    };

    return (
        <Tooltip
            open={isOpen}
            onOpenChange={(open) => {
                if (open || !focusScrollHold.isHeld()) {
                    setIsOpen(open);
                }
            }}
        >
            <TooltipTrigger
                asChild
                // Each way of closing it on purpose ends the hold first: here, on Escape and on a press.
                onFocus={focusScrollHold.start}
                onBlur={focusScrollHold.release}
                // The tooltip closes itself on leave only through its content, which a live control doesn't have.
                onPointerLeave={() => {
                    if (reason === null) {
                        setIsOpen(false);
                    }
                }}
                onPointerDown={(event) => {
                    focusScrollHold.release();
                    pressedWithRef.current = event.pointerType;
                }}
                // A natively disabled control gets no click, so the release is its press.
                onPointerUp={(event) => openIfRefused(event.currentTarget)}
                // Enter and Space click a button, but not a slider such as a knob.
                onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                        openIfRefused(event.currentTarget);
                    }
                }}
            >
                <ReasonArea keepsReason={keepsReason}>{children(reason === null ? undefined : reasonId)}</ReasonArea>
            </TooltipTrigger>
            {reason === null ? null : (
                <>
                    <span ref={setReasonNode} id={reasonId} hidden>
                        {reason}
                    </span>
                    <TooltipContent
                        collisionBoundary={deviceWindow}
                        collisionPadding={8}
                        onEscapeKeyDown={focusScrollHold.release}
                        onPointerDownOutside={focusScrollHold.release}
                    >
                        {reason}
                    </TooltipContent>
                </>
            )}
        </Tooltip>
    );
};
