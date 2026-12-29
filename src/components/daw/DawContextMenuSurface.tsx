import {
    type ComponentPropsWithRef,
    type CSSProperties,
    type FocusEvent,
    type ReactElement,
    type ReactNode,
    useEffect,
    useRef,
} from 'react';

import { createPortal } from 'react-dom';

import { cn } from '#/utils/Styles/cn';
import { MENU_PANEL_CLASS_NAME } from '#/utils/Styles/menuShape';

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
};

// Keeps the menu inside the viewport: it opens below the pointer unless there is not room, and then flips above it.
export const menuPositionStyle = ({ x, y, xClampOffset, yClampOffset, anchorY }: MenuPositionInput): CSSProperties => {
    const farEdgeInset = 8;
    const availableAbove = Math.max(0, y - farEdgeInset);
    const availableBelow = Math.max(0, window.innerHeight - y - farEdgeInset);
    const useBottomAnchor = anchorY === 'up' || (availableBelow < yClampOffset && availableAbove > availableBelow);
    const left = Math.max(farEdgeInset, Math.min(x, window.innerWidth - xClampOffset));

    if (useBottomAnchor) {
        const bottom = Math.max(farEdgeInset, window.innerHeight - y);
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

export const DawContextMenuSurface = ({
    x,
    y,
    children,
    xClampOffset = 200,
    yClampOffset = 400,
    anchorY = 'down',
    backdrop = false,
    portal = true,
    onClose,
    className,
    style,
    ref,
    ...props
}: DawContextMenuSurfaceProps): ReactElement => {
    const surfaceRef = useRef<HTMLDivElement | null>(null);
    const returnFocusRef = useRef<HTMLElement | null>(null);

    // Focus has to move into the menu, or the keydown never originates inside
    // the gated surface: the global shortcut layer classifies keydowns by their
    // target's closest `role="menu"` ancestor
    // (`CommandInterface/.../keyboardShortcutsContract.ts`), so an unfocused
    // menu leaves Delete free to delete the selected clips behind it (#3831).
    // On close focus returns where it came from, the same dismiss-restore
    // contract as the shortcut cheat sheet.
    useEffect(() => {
        const activeElement = document.activeElement;
        returnFocusRef.current = activeElement instanceof HTMLElement ? activeElement : null;
        surfaceRef.current?.focus();

        return () => {
            returnFocusRef.current?.focus();
            returnFocusRef.current = null;
        };
    }, []);

    const setSurfaceRef = (node: HTMLDivElement | null): void => {
        surfaceRef.current = node;
        if (typeof ref === 'function') {
            ref(node);
        } else if (ref) {
            ref.current = node;
        }
    };

    // Focus leaving a focused menu surface closes it — the WAI-ARIA menu
    // convention, and it keeps keydowns from falling through to the global
    // shortcut layer ungated once the menu no longer owns the keyboard.
    const handleSurfaceBlur = (event: FocusEvent<HTMLDivElement>): void => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
            onClose?.();
        }
    };

    const positionStyle = menuPositionStyle({ x, y, xClampOffset, yClampOffset, anchorY });

    const surface = (
        <>
            {backdrop && onClose ? (
                <button
                    aria-label="Close context menu"
                    className="fixed inset-0 z-40 cursor-default appearance-none border-0 bg-transparent p-0"
                    onClick={onClose}
                    type="button"
                />
            ) : null}
            <div
                ref={setSurfaceRef}
                tabIndex={-1}
                onBlur={handleSurfaceBlur}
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

    return createPortal(surface, document.body);
};
