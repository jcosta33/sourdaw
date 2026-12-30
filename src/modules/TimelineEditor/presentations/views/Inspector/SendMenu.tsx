import { type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactElement, useRef, useState } from 'react';

import { Check } from 'lucide-react';

import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';
import { DawMenuButton } from '#/components/daw/DawMenuParts';
import { isMacPlatform } from '#/utils/platformCapabilities';
import { useContextMenuDismiss } from '#/utils/UI/useContextMenuDismiss';

type MenuPosition = { x: number; y: number };

/**
 * A Mac's Ctrl-click asks for the row's menu with the primary button, so the
 * slider would move the level on its way unless the press is prevented.
 */
export function keepLevelOnMenuPress(event: PointerEvent): void {
    if (event.ctrlKey && isMacPlatform()) {
        event.preventDefault();
    }
}

/** Where a send row's menu is open, from a right-click or the context-menu keys. */
export const useSendMenu = () => {
    const [position, setPosition] = useState<MenuPosition | null>(null);

    const openAtPointer = (event: MouseEvent<HTMLElement>): void => {
        // The field for a typed level keeps the browser's own menu, for paste.
        if (event.target instanceof HTMLInputElement && event.target.type === 'text') {
            return;
        }
        event.preventDefault();
        setPosition({ x: event.clientX, y: event.clientY });
    };

    const openFromKeyboard = (event: KeyboardEvent<HTMLElement>): void => {
        const asksForMenu = event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey);
        if (!asksForMenu) {
            return;
        }
        // Stops the browser raising its own `contextmenu` event for the same press.
        event.preventDefault();
        const row = event.currentTarget.getBoundingClientRect();
        setPosition({ x: row.left, y: row.bottom });
    };

    const close = (): void => {
        setPosition(null);
    };

    return { position, openAtPointer, openFromKeyboard, close };
};

type SendMenuProps = {
    label: string;
    position: MenuPosition;
    isPreFader: boolean;
    onTogglePreFader: () => void;
    onClose: () => void;
};

export const SendMenu = ({ label, position, isPreFader, onTogglePreFader, onClose }: SendMenuProps): ReactElement => {
    const menuRef = useRef<HTMLDivElement>(null);
    useContextMenuDismiss(menuRef, onClose);

    return (
        <DawContextMenuSurface
            ref={menuRef}
            x={position.x}
            y={position.y}
            xClampOffset={180}
            yClampOffset={48}
            aria-label={label}
            onClose={onClose}
        >
            <DawMenuButton
                role="menuitemcheckbox"
                aria-checked={isPreFader}
                leadingContent={isPreFader ? <Check className="size-3" /> : undefined}
                onClick={() => {
                    onTogglePreFader();
                    onClose();
                }}
            >
                Pre-fader
            </DawMenuButton>
        </DawContextMenuSurface>
    );
};
