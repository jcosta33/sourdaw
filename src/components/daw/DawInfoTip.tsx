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
import { isDomNode } from '#/utils/UI/domRealm';

/** A `hint` follows the pointer and keyboard focus; a `pinned` tip was pressed and stays until dismissed. */
type TipState = 'closed' | 'hint' | 'pinned';

type OutsideDismissal = {
    tip: TipState;
    iconRef: RefObject<HTMLButtonElement | null>;
    textRef: RefObject<HTMLDivElement | null>;
    dismiss: () => void;
};

/**
 * Closes a showing tip on a press elsewhere. It listens in the capture phase, so that a control which stops or
 * prevents its own `pointerdown` still dismisses. It also closes a pinned tip when the icon scrolls, because the
 * tooltip's close request does not say why it was made. A hint is left to the tooltip there.
 */
function useOutsideDismissal({ tip, iconRef, textRef, dismiss }: OutsideDismissal): void {
    useEffect(() => {
        if (tip === 'closed') {
            return undefined;
        }
        const ownerDoc = iconRef.current?.ownerDocument ?? document;

        const handlePointerDown = ({ target }: Event) => {
            const isOnTip = [iconRef, textRef].some(
                (ref) => isDomNode(target) && ref.current?.contains(target) === true
            );
            if (!isOnTip) {
                dismiss();
            }
        };
        const handleScroll = ({ target }: Event) => {
            if (isDomNode(target) && target.contains(iconRef.current)) {
                dismiss();
            }
        };

        ownerDoc.addEventListener('pointerdown', handlePointerDown, true);
        if (tip === 'pinned') {
            ownerDoc.addEventListener('scroll', handleScroll, true);
        }
        return () => {
            ownerDoc.removeEventListener('pointerdown', handlePointerDown, true);
            ownerDoc.removeEventListener('scroll', handleScroll, true);
        };
    }, [tip, iconRef, textRef, dismiss]);
}

/** Keeps a press on the tip from also acting on whatever surrounds its icon. */
const stopAtTip = (event: MouseEvent) => event.stopPropagation();

/**
 * Tracks whether a pointer focused the icon. A surrounding row must not act on a keyboard press of the icon; after
 * a pointer focused it, the keys travel on, so that Space still plays.
 */
function useIconFocus(iconRef: RefObject<HTMLButtonElement | null>) {
    const isPointerFocusedRef = useRef(false);
    const isIconFocused = (): boolean => {
        const icon = iconRef.current;
        return icon !== null && icon.ownerDocument.activeElement === icon;
    };

    return {
        // A tap sends its mousedown just before the focus, and a touch that scrolls or is cancelled sends none.
        noteMouseDown: () => {
            if (!isIconFocused()) {
                isPointerFocusedRef.current = true;
            }
        },
        // A press dragged off an icon it never focused must not mark a later focus from the keyboard.
        notePointerLeave: () => {
            if (!isIconFocused()) {
                isPointerFocusedRef.current = false;
            }
        },
        // Not every browser focuses a clicked button, and tabbing on closes the tip only from a focused one.
        takeFocus: (click: MouseEvent) => {
            if (!isIconFocused()) {
                // A pointer's click counts its presses. It may be all that arrives of one.
                if (click.detail > 0) {
                    isPointerFocusedRef.current = true;
                }
                iconRef.current?.focus({ preventScroll: true });
            }
        },
        forgetFocus: () => {
            isPointerFocusedRef.current = false;
        },
        stopKeyboardActivation: (event: KeyboardEvent) => {
            const isActivation = event.key === 'Enter' || event.key === ' ';
            const isModified = event.ctrlKey || event.metaKey || event.altKey || event.shiftKey;
            if (isActivation && !isModified && !isPointerFocusedRef.current) {
                event.stopPropagation();
            }
        },
    };
}

export function DawInfoTip({ about, children }: { about: string; children: string }): ReactElement {
    const [tip, setTip] = useState<TipState>('closed');
    const iconRef = useRef<HTMLButtonElement>(null);
    const textRef = useRef<HTMLDivElement>(null);
    const isMainButtonHeldRef = useRef(false);
    const open = tip !== 'closed';
    const dismiss = () => setTip('closed');

    useOutsideDismissal({ tip, iconRef, textRef, dismiss });
    const { noteMouseDown, notePointerLeave, takeFocus, forgetFocus, stopKeyboardActivation } = useIconFocus(iconRef);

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
    };

    const handlePointerLeave = () => {
        isMainButtonHeldRef.current = false;
        notePointerLeave();
    };

    const handleClick = (event: MouseEvent) => {
        stopAtTip(event);
        isMainButtonHeldRef.current = false;
        takeFocus(event);
        setTip(tip === 'pinned' ? 'closed' : 'pinned');
    };

    const handleBlur = () => {
        forgetFocus();
        dismiss();
    };

    return (
        <Tooltip open={open} onOpenChange={handleOpenChange}>
            <TooltipTrigger
                asChild
                onPointerDown={handlePointerDown}
                onPointerLeave={handlePointerLeave}
                onMouseDown={noteMouseDown}
                onClick={handleClick}
                onDoubleClick={stopAtTip}
                onKeyDown={stopKeyboardActivation}
                onBlur={handleBlur}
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
