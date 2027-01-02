import {
    type ComponentPropsWithRef,
    type CSSProperties,
    type FocusEvent,
    type KeyboardEvent,
    type ReactElement,
    type ReactNode,
    type RefObject,
    useEffect,
    useRef,
} from 'react';

import { createPortal } from 'react-dom';

import { usePortalContainer } from '#/components/ui/portalContainer';
import { cn } from '#/utils/Styles/cn';
import { MENU_MARGIN_SLOT_CLASS_NAME, MENU_PANEL_CLASS_NAME } from '#/utils/Styles/menuShape';
import { isDomElement, isHtmlElement } from '#/utils/UI/domRealm';

type DawContextMenuSurfaceProps = ComponentPropsWithRef<'div'> & {
    x: number;
    y: number;
    children?: ReactNode;
    xClampOffset?: number;
    yClampOffset?: number;
    anchorY?: 'down' | 'up' | 'auto';
    backdrop?: boolean;
    portal?: boolean;
    onClose?: () => void;
    style?: CSSProperties;
};

type MenuPositionInput = {
    x: number;
    y: number;
    xClampOffset: number;
    yClampOffset: number;
    anchorY: 'down' | 'up' | 'auto';
    targetWindow?: Window;
};

type TypeaheadState = {
    prefix: string;
    lastCharacter: string;
    timeoutId: number | null;
};

const MENU_ENTRY_SELECTOR = 'button, a[href], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]';
const MENU_MARGIN_SLOT_CLASS_NAMES = MENU_MARGIN_SLOT_CLASS_NAME.split(' ');
const IME_COMPOSITION_KEY_CODE = 229;
const TYPEAHEAD_TIMEOUT_MS = 500;

// Keeps the menu inside the viewport: it opens below the pointer unless there is not room, and then flips above it.
export const menuPositionStyle = ({
    x,
    y,
    xClampOffset,
    yClampOffset,
    anchorY,
    targetWindow = window,
}: MenuPositionInput): CSSProperties => {
    const farEdgeInset = 8;
    const availableAbove = Math.max(0, y - farEdgeInset);
    const availableBelow = Math.max(0, targetWindow.innerHeight - y - farEdgeInset);
    const useBottomAnchor = anchorY === 'up' || (availableBelow < yClampOffset && availableAbove > availableBelow);
    const left = Math.max(farEdgeInset, Math.min(x, targetWindow.innerWidth - xClampOffset));

    if (useBottomAnchor) {
        const bottom = Math.max(farEdgeInset, targetWindow.innerHeight - y);
        return {
            left,
            maxHeight: `calc(100vh - ${String(bottom + farEdgeInset)}px)`,
            overflowY: 'auto',
            bottom,
        };
    }

    const top = Math.max(farEdgeInset, y);
    return {
        left,
        maxHeight: `calc(100vh - ${String(top + farEdgeInset)}px)`,
        overflowY: 'auto',
        top,
    };
};

const isMenuMarginSlot = (element: Element): boolean =>
    MENU_MARGIN_SLOT_CLASS_NAMES.every((className) => element.classList.contains(className));

const readVisibleText = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) {
        return node.textContent ?? '';
    }
    if (!isDomElement(node)) {
        return '';
    }
    if (node.getAttribute('aria-hidden') === 'true' || isMenuMarginSlot(node)) {
        return '';
    }

    let text = '';
    for (const child of node.childNodes) {
        text += readVisibleText(child);
    }
    return text;
};

const getEntryLabel = (entry: HTMLElement): string => {
    const visibleText = readVisibleText(entry).replaceAll(/\s+/g, ' ').trim();
    if (visibleText.length > 0) {
        return visibleText;
    }

    const ariaLabel = entry.getAttribute('aria-label')?.trim();
    if (ariaLabel) {
        return ariaLabel;
    }
    return entry.getAttribute('title')?.trim() ?? '';
};

const getEnabledMenuEntries = (surface: HTMLElement): HTMLElement[] => {
    const entries = Array.from(surface.querySelectorAll<HTMLElement>(MENU_ENTRY_SELECTOR));
    return entries.filter((entry) => !entry.matches(':disabled') && entry.getAttribute('aria-disabled') !== 'true');
};

const isPrintableKeyCharacter = (key: string): boolean => {
    if (key.length !== 1) {
        return false;
    }
    const characterCode = key.charCodeAt(0);
    return characterCode > 0x1f && characterCode !== 0x7f;
};

const isTypeaheadCharacter = (event: KeyboardEvent<HTMLDivElement>): boolean => {
    if (event.key === ' ' || event.ctrlKey || event.metaKey || event.altKey) {
        return false;
    }
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === IME_COMPOSITION_KEY_CODE) {
        return false;
    }
    return isPrintableKeyCharacter(event.key);
};

const clearTypeaheadTimeout = (state: TypeaheadState, targetWindow: Window): void => {
    if (state.timeoutId === null) {
        return;
    }
    targetWindow.clearTimeout(state.timeoutId);
    state.timeoutId = null;
};

const resetTypeahead = (state: TypeaheadState, targetWindow: Window): void => {
    clearTypeaheadTimeout(state, targetWindow);
    state.prefix = '';
    state.lastCharacter = '';
};

const isNavigationPress = ({ key, ctrlKey, metaKey, altKey }: KeyboardEvent<HTMLDivElement>): boolean => {
    if (ctrlKey || metaKey || altKey) {
        return false;
    }
    return key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End';
};

const moveMenuFocus = (event: KeyboardEvent<HTMLDivElement>, entries: HTMLElement[], currentIndex: number): void => {
    event.preventDefault();
    event.stopPropagation();

    if (entries.length === 0) {
        return;
    }

    let nextIndex: number;
    if (event.key === 'Home') {
        nextIndex = 0;
    } else if (event.key === 'End') {
        nextIndex = entries.length - 1;
    } else if (currentIndex < 0) {
        nextIndex = event.key === 'ArrowDown' ? 0 : entries.length - 1;
    } else {
        const direction = event.key === 'ArrowDown' ? 1 : -1;
        nextIndex = (currentIndex + direction + entries.length) % entries.length;
    }

    entries[nextIndex]?.focus({ preventScroll: true });
};

type TypeaheadKeyInput = {
    event: KeyboardEvent<HTMLDivElement>;
    entries: HTMLElement[];
    currentIndex: number;
    typeahead: TypeaheadState;
    targetWindow: Window;
};

const handleTypeaheadKey = ({ event, entries, currentIndex, typeahead, targetWindow }: TypeaheadKeyInput): void => {
    if (!isTypeaheadCharacter(event)) {
        return;
    }

    clearTypeaheadTimeout(typeahead, targetWindow);

    // Repeating a character cycles matches; other characters refine the prefix.
    const character = event.key.toLowerCase();
    const prefix = character === typeahead.lastCharacter ? character : `${typeahead.prefix}${character}`;
    const startIndex = currentIndex < 0 ? 0 : currentIndex + 1;
    const wrappingEntries = entries.slice(startIndex).concat(entries.slice(0, startIndex));
    const match = wrappingEntries.find((entry) => getEntryLabel(entry).toLowerCase().startsWith(prefix));

    if (!match) {
        resetTypeahead(typeahead, targetWindow);
        return;
    }

    typeahead.prefix = prefix;
    typeahead.lastCharacter = character;
    typeahead.timeoutId = targetWindow.setTimeout(() => {
        resetTypeahead(typeahead, targetWindow);
    }, TYPEAHEAD_TIMEOUT_MS);

    event.preventDefault();
    event.stopPropagation();
    match.focus({ preventScroll: true });
};

const handleMenuKeyDown = (
    event: KeyboardEvent<HTMLDivElement>,
    typeahead: TypeaheadState,
    targetDoc: Document,
    targetWindow: Window
): void => {
    const surface = event.currentTarget;
    const activeElement = targetDoc.activeElement;
    const entries = getEnabledMenuEntries(surface);
    const currentIndex = entries.findIndex((entry) => entry === activeElement);
    const surfaceIsFocused = activeElement === surface;

    if (!surfaceIsFocused && currentIndex < 0) {
        return;
    }

    if (isNavigationPress(event)) {
        resetTypeahead(typeahead, targetWindow);
        moveMenuFocus(event, entries, currentIndex);
        return;
    }

    handleTypeaheadKey({ event, entries, currentIndex, typeahead, targetWindow });
};

/** Whether the focus is still the closing menu's to hand back: on nothing, on the page, or in the menu itself. */
const isFocusUnclaimed = (surface: HTMLElement | null, targetDoc: Document): boolean => {
    const focused = targetDoc.activeElement;
    return focused === null || focused === targetDoc.body || surface?.contains(focused) === true;
};

type MenuFocusInput = {
    surfaceRef: RefObject<HTMLDivElement | null>;
    typeaheadRef: RefObject<TypeaheadState>;
    hasCustomKeyDown: boolean;
    targetDoc: Document;
    targetWindow: Window;
};

const useMenuFocus = ({
    surfaceRef,
    typeaheadRef,
    hasCustomKeyDown,
    targetDoc,
    targetWindow,
}: MenuFocusInput): void => {
    const hasCustomKeyDownRef = useRef(hasCustomKeyDown);
    const returnFocusRef = useRef<HTMLElement | null>(null);

    // Focus has to move into the menu, or the keydown never originates inside
    // the gated surface: the global shortcut layer classifies keydowns by their
    // target's closest `role="menu"` ancestor
    // (`CommandInterface/.../keyboardShortcutsContract.ts`), so an unfocused
    // menu leaves Delete free to delete the selected clips behind it (#3831).
    // On close focus returns where it came from, the same dismiss-restore
    // contract as the shortcut cheat sheet. A control that has taken the focus
    // meanwhile keeps it: pressing it is what closed the menu, and pulling the
    // focus back would end its drag and send its keys elsewhere.
    useEffect(() => {
        const activeElement = targetDoc.activeElement;
        returnFocusRef.current = isHtmlElement(activeElement) ? activeElement : null;

        const surface = surfaceRef.current;
        if (surface) {
            // A consumer with its own key handler owns initial entry focus; otherwise start on the first enabled entry.
            const firstEntry = hasCustomKeyDownRef.current ? undefined : getEnabledMenuEntries(surface)[0];
            const focusTarget = firstEntry ?? surface;
            focusTarget.focus({ preventScroll: true });
        }

        const typeahead = typeaheadRef.current;
        return () => {
            resetTypeahead(typeahead, targetWindow);
            if (isFocusUnclaimed(surface, targetDoc)) {
                returnFocusRef.current?.focus({ preventScroll: true });
            }
            returnFocusRef.current = null;
        };
    }, [surfaceRef, typeaheadRef, targetDoc, targetWindow]);
};

function resolvePortalTargetContext(portalContainer: HTMLElement | null): {
    portalTarget: HTMLElement;
    targetDoc: Document;
    targetWin: Window;
} {
    const portalTarget = portalContainer ?? document.body;
    const targetDoc = portalTarget.ownerDocument;
    return {
        portalTarget,
        targetDoc,
        targetWin: targetDoc.defaultView ?? window,
    };
}

function assignSurfaceRef(
    node: HTMLDivElement | null,
    surfaceRef: RefObject<HTMLDivElement | null>,
    forwardedRef: ComponentPropsWithRef<'div'>['ref']
): void {
    surfaceRef.current = node;
    if (typeof forwardedRef === 'function') {
        forwardedRef(node);
    } else if (forwardedRef) {
        forwardedRef.current = node;
    }
}

function MenuBackdrop({ onClose }: { onClose: () => void }): ReactElement {
    return (
        <button
            aria-label="Close context menu"
            className="fixed inset-0 z-40 cursor-default appearance-none border-0 bg-transparent p-0"
            onClick={onClose}
            type="button"
        />
    );
}

export const DawContextMenuSurface = ({
    x,
    y,
    children,
    xClampOffset = 200,
    yClampOffset = 400,
    anchorY = 'down',
    backdrop = false,
    portal = true,
    role = 'menu',
    onClose,
    onBlur,
    onKeyDown,
    className,
    style,
    ref,
    ...props
}: DawContextMenuSurfaceProps): ReactElement => {
    const { portalTarget, targetDoc, targetWin } = resolvePortalTargetContext(usePortalContainer());
    const surfaceRef = useRef<HTMLDivElement | null>(null);
    const typeaheadRef = useRef<TypeaheadState>({ prefix: '', lastCharacter: '', timeoutId: null });

    useMenuFocus({
        surfaceRef,
        typeaheadRef,
        hasCustomKeyDown: onKeyDown !== undefined,
        targetDoc,
        targetWindow: targetWin,
    });

    const handleSurfaceBlur = (event: FocusEvent<HTMLDivElement>): void => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
            onClose?.();
        }
        onBlur?.(event);
    };

    const handleSurfaceKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
        onKeyDown?.(event);
        if (event.defaultPrevented) {
            return;
        }
        handleMenuKeyDown(event, typeaheadRef.current, targetDoc, targetWin);
    };

    const positionStyle = menuPositionStyle({ x, y, xClampOffset, yClampOffset, anchorY, targetWindow: targetWin });

    const surface = (
        <>
            {backdrop && onClose ? <MenuBackdrop onClose={onClose} /> : null}
            <div
                ref={(node) => assignSurfaceRef(node, surfaceRef, ref)}
                role={role}
                tabIndex={-1}
                onBlur={handleSurfaceBlur}
                onKeyDown={handleSurfaceKeyDown}
                className={cn(
                    // The focused surface draws its own keyboard ring; a focused entry still draws its own.
                    'daw-floating-surface fixed z-50 focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring',
                    MENU_PANEL_CLASS_NAME,
                    className
                )}
                style={{ ...positionStyle, ...style }}
                {...props}
            >
                {children}
            </div>
        </>
    );

    if (!portal) {
        return <>{surface}</>;
    }

    return createPortal(surface, portalTarget);
};
