import { type ReactElement, useRef } from 'react';

import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';
import { DawMenuButton } from '#/components/daw/DawMenuParts';
import { useContextMenuDismiss } from '#/utils/UI/useContextMenuDismiss';

import { type DeviceEditor } from './deriveDeviceSlot';

type DeviceCardMenuProps = {
    deviceName: string;
    anchor: { x: number; y: number };
    editor: DeviceEditor | null;
    onToggleEditor: () => void;
    onRemove: (handsFocusOn: boolean) => void;
    onClose: () => void;
};

export const DeviceCardMenu = ({
    deviceName,
    anchor,
    editor,
    onToggleEditor,
    onRemove,
    onClose,
}: DeviceCardMenuProps): ReactElement => {
    const menuRef = useRef<HTMLDivElement>(null);
    useContextMenuDismiss(menuRef, onClose);

    const run = (command: () => void): void => {
        onClose();
        command();
    };

    return (
        <DawContextMenuSurface
            ref={menuRef}
            aria-label={`${deviceName} actions`}
            x={anchor.x}
            y={anchor.y}
            yClampOffset={80}
            onClose={onClose}
            onContextMenu={(event) => event.preventDefault()}
        >
            {editor ? (
                <DawMenuButton role="menuitem" onClick={() => run(onToggleEditor)}>
                    {editor.isOpen ? 'Close editor' : 'Open editor'}
                </DawMenuButton>
            ) : null}
            {/* Only a key press hands focus on, however the menu was opened. */}
            <DawMenuButton role="menuitem" onClick={(event) => run(() => onRemove(event.detail === 0))}>
                Remove
            </DawMenuButton>
        </DawContextMenuSurface>
    );
};
