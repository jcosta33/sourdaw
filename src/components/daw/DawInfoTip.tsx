import {
    type KeyboardEvent,
    type MouseEvent,
    type PointerEvent,
    type ReactElement,
    type RefObject,
    useEffect,
    useRef,
    useState,
} from 'react';

import { Info } from 'lucide-react';

import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { cn } from '#/utils/Styles/cn';

/** A `hint` follows the pointer and keyboard focus; a `pinned` tip was pressed and stays until dismissed. */
type TipState = 'closed' | 'hint' | 'pinned';

type PinnedDismissal = {
    pinned: boolean;
    iconRef: RefObject<HTMLButtonElement | null>;
    textRef: RefObject<HTMLDivElement | null>;
    dismiss: () => void;
};

/**
 * Listens in the capture phase, so that a control which stops its own `pointerdown` still dismisses. A scroll is
 * watched here too, because the tooltip's close request does not say why it was made.
 */
function usePinnedDismissal({ pinned, iconRef, textRef, dismiss }: PinnedDismissal): void {
    useEffect(() => {
        if (!pinned) {
            return undefined;
        }

        const handlePointerDown = ({ target }: Event) => {
            const isOnTip = [iconRef, textRef].some(
                (ref) => target instanceof Node && ref.current?.contains(target) === true
            );
            if (!isOnTip) {
                dismiss();
            }
        };
        const handleScroll = ({ target }: Event) => {
            if (target instanceof Node && target.contains(iconRef.current)) {
                dismiss();
            }
        };

        document.addEventListener('pointerdown', handlePointerDown, true);
        document.addEventListener('scroll', handleScroll, true);
        return () => {
            document.removeEventListener('pointerdown', handlePointerDown, true);
            document.removeEventListener('scroll', handleScroll, true);
        };
    }, [pinned, iconRef, textRef, dismiss]);
}

/**
 * Keeps unmodified Enter and Space on a keyboard-focused icon from a surrounding row. On an icon that a pointer
 * focused they travel on, so that Space still plays. Focus counts as the pointer's only when it follows a press
 * on the icon with no key in between, so pressing an icon the keyboard already focused changes nothing.
 */
function useKeyboardActivationGuard() {
    const isPressedRef = useRef(false);
    const isPointerFocusedRef = useRef(false);

    const forgetPress = () => {
        isPressedRef.current = false;
    };

    return {
        notePress: () => {
            isPressedRef.current = true;
            document.addEventListener('keydown', forgetPress, { capture: true, once: true });
        },
        noteFocus: () => {
            isPointerFocusedRef.current = isPressedRef.current;
            forgetPress();
        },
        guardKey: (event: KeyboardEvent) => {
            if (event.key === 'Tab') {
                isPointerFocusedRef.current = false;
            }
            const isActivation = event.key === 'Enter' || event.key === ' ';
            const isModified = event.ctrlKey || event.metaKey || event.altKey || event.shiftKey;
            if (isActivation && !isModified && !isPointerFocusedRef.current) {
                event.stopPropagation();
            }
        },
    };
}

/** Keeps a press on the tip from also acting on whatever surrounds its icon. */
const stopAtTip = (event: MouseEvent) => event.stopPropagation();

export function DawInfoTip({ about, children }: { about: string; children: string }): ReactElement {
    const [tip, setTip] = useState<TipState>('closed');
    const iconRef = useRef<HTMLButtonElement>(null);
    const textRef = useRef<HTMLDivElement>(null);
    const isMainButtonHeldRef = useRef(false);
    const open = tip !== 'closed';
    const dismiss = () => setTip('closed');

    usePinnedDismissal({ pinned: tip === 'pinned', iconRef, textRef, dismiss });
    const keyboard = useKeyboardActivationGuard();

    // The tooltip also asks to close when its icon is pressed and when the pointer leaves. A held press ignores
    // the first, so a showing hint doesn't blink before the click, and a pinned tip ignores both.
    const handleOpenChange = (next: boolean) => {
        if (!next && isMainButtonHeldRef.current) {
            return;
        }
        setTip((current) => {
            if (current === 'pinned') {
                return current;
            }
            return next ? 'hint' : 'closed';
        });
    };

    const handlePointerDown = (event: PointerEvent) => {
        isMainButtonHeldRef.current = event.button === 0;
        keyboard.notePress();
    };

    const handlePointerLeave = () => {
        isMainButtonHeldRef.current = false;
    };

    const handleClick = (event: MouseEvent) => {
        stopAtTip(event);
        isMainButtonHeldRef.current = false;
        // Not every browser focuses a clicked button, and tabbing on closes the tip only from a focused one.
        iconRef.current?.focus({ preventScroll: true });
        setTip(tip === 'pinned' ? 'closed' : 'pinned');
    };

    return (
        <Tooltip open={open} onOpenChange={handleOpenChange}>
            <TooltipTrigger
                asChild
                onPointerDown={handlePointerDown}
                onPointerLeave={handlePointerLeave}
                onClick={handleClick}
                onDoubleClick={stopAtTip}
                onFocus={keyboard.noteFocus}
                onKeyDown={keyboard.guardKey}
                onBlur={dismiss}
            >
                <Button
                    ref={iconRef}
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
                ref={textRef}
                onEscapeKeyDown={dismiss}
                // Pressing the tip's own text must not take focus from the icon, which would close it.
                onPointerDown={(event) => event.preventDefault()}
                onClick={stopAtTip}
                onDoubleClick={stopAtTip}
            >
                {children}
            </TooltipContent>
        </Tooltip>
    );
}
