import { type FocusEvent, type ReactElement, type RefObject } from 'react';

import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';
import { DawMenuButton } from '#/components/daw/DawMenuParts';

import { handleMenuArrowKeys } from './menuKeyboard';
import { type ChannelValueMenuAnchor, type ChannelValueMenuController } from './useChannelValueMenu';

type ChannelValueMenuProps = {
    label: string;
    menu: ChannelValueMenuAnchor;
    menuRef: RefObject<HTMLDivElement | null>;
    onClose: () => void;
    onReset: () => void;
    onEnter: () => void;
    onCopy: () => void;
    onPaste: () => void;
    onBlurCapture: (event: FocusEvent<HTMLDivElement>) => void;
};

const ChannelValueMenu = ({
    label,
    menu,
    menuRef,
    onClose,
    onReset,
    onEnter,
    onCopy,
    onPaste,
    onBlurCapture,
}: ChannelValueMenuProps): ReactElement => (
    <DawContextMenuSurface
        ref={menuRef}
        role="menu"
        aria-label={label}
        x={menu.x}
        y={menu.y}
        onClose={onClose}
        onClick={(event) => event.stopPropagation()}
        onContextMenu={(event) => event.stopPropagation()}
        onBlurCapture={onBlurCapture}
        onKeyDown={handleMenuArrowKeys}
    >
        <DawMenuButton role="menuitem" onClick={onReset}>
            Reset to Default
        </DawMenuButton>
        <DawMenuButton role="menuitem" onClick={onEnter}>
            Enter Value
        </DawMenuButton>
        <DawMenuButton role="menuitem" onClick={onCopy}>
            Copy Value
        </DawMenuButton>
        <DawMenuButton role="menuitem" onClick={onPaste}>
            Paste Value
        </DawMenuButton>
    </DawContextMenuSurface>
);

type ChannelValueMenusProps = {
    trackName: string;
    gain: ChannelValueMenuController;
    pan?: ChannelValueMenuController;
};

export const ChannelValueMenus = ({ trackName, gain, pan }: ChannelValueMenusProps): ReactElement => (
    <>
        {gain.menu ? (
            <ChannelValueMenu
                label={`${trackName} gain actions`}
                menu={gain.menu}
                menuRef={gain.menuRef}
                onClose={gain.closeMenu}
                onReset={gain.reset}
                onEnter={() => gain.enterValue()}
                onCopy={() => gain.copyValue()}
                onPaste={() => gain.pasteValue()}
                onBlurCapture={gain.onMenuBlurCapture}
            />
        ) : null}
        {pan?.menu ? (
            <ChannelValueMenu
                label={`${trackName} pan actions`}
                menu={pan.menu}
                menuRef={pan.menuRef}
                onClose={pan.closeMenu}
                onReset={pan.reset}
                onEnter={() => pan.enterValue()}
                onCopy={() => pan.copyValue()}
                onPaste={() => pan.pasteValue()}
                onBlurCapture={pan.onMenuBlurCapture}
            />
        ) : null}
    </>
);
