import { type MouseEvent, type ReactElement, useRef, useState } from 'react';

import { Info } from 'lucide-react';

import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';

/** A `hint` follows the pointer and keyboard focus; a `pinned` tip was pressed and stays until dismissed. */
type TipState = 'closed' | 'hint' | 'pinned';

export function DawInfoTip({ about, children }: { about: string; children: string }): ReactElement {
    const [tip, setTip] = useState<TipState>('closed');
    const triggerRef = useRef<HTMLButtonElement>(null);
    const wasPinnedAtPointerDownRef = useRef(false);
    const open = tip !== 'closed';

    // The tooltip asks to close on a press of its trigger and when the pointer leaves, neither of which may
    // close a pinned tip. So a pinned tip is closed only by the handlers below.
    const handleOpenChange = (next: boolean) => {
        setTip((current) => {
            if (current === 'pinned') {
                return current;
            }
            return next ? 'hint' : 'closed';
        });
    };

    const handlePointerDown = () => {
        wasPinnedAtPointerDownRef.current = tip === 'pinned';
        // Pinning a showing hint before the tooltip asks to close it keeps it from blinking.
        if (tip === 'hint') {
            setTip('pinned');
        }
    };

    const handleClick = (event: MouseEvent) => {
        event.stopPropagation();
        // A click from the keyboard has no pointer press before it, and counts no presses.
        const wasPinned = event.detail === 0 ? tip === 'pinned' : wasPinnedAtPointerDownRef.current;
        setTip(wasPinned ? 'closed' : 'pinned');
    };

    const handlePointerDownOutside = (event: { target: EventTarget | null }) => {
        const isOnTrigger = event.target instanceof Node && triggerRef.current?.contains(event.target) === true;
        if (!isOnTrigger) {
            setTip('closed');
        }
    };

    return (
        <Tooltip open={open} onOpenChange={handleOpenChange}>
            <TooltipTrigger
                asChild
                onPointerDown={handlePointerDown}
                onClick={handleClick}
                onBlur={() => setTip('closed')}
            >
                <Button
                    ref={triggerRef}
                    type="button"
                    variant="bare"
                    size="bare"
                    aria-label={`About ${about}`}
                    className={cn(
                        'relative size-3.5 rounded-full align-middle text-text-secondary hover:text-text-primary',
                        'before:absolute before:-inset-[5px] focus-visible:daw-forced-focus',
                        open && 'text-text-primary'
                    )}
                >
                    <Info aria-hidden className="size-3" />
                </Button>
            </TooltipTrigger>
            <TooltipContent
                onEscapeKeyDown={() => setTip('closed')}
                onPointerDownOutside={handlePointerDownOutside}
                // Pressing the tip's own text must not take focus from the icon, which would close it, and its
                // events still bubble to whatever surrounds the icon.
                onPointerDown={(event) => event.preventDefault()}
                onClick={(event) => event.stopPropagation()}
            >
                {children}
            </TooltipContent>
        </Tooltip>
    );
}
