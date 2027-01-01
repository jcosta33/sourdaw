import { type ReactElement, useEffect } from 'react';

import { DawContextMenuSurface } from '#/components/daw/DawContextMenuSurface';

import { type Track } from '../../../models/TrackViewTypes';
import { useChannelStripActions } from '../../hooks/useChannelStripActions';

import { StripCheckOption } from './expandedChannelStrip/ChannelStripContextMenu';
import { focusFirstMenuItem, handleMenuArrowKeys } from './expandedChannelStrip/menuKeyboard';
import { type StripMenu } from './expandedChannelStrip/useStripMenu';

type MasterStripMenuProps = {
    track: Track;
    position: NonNullable<StripMenu['position']>;
    menuRef: StripMenu['menuRef'];
    onClose: StripMenu['close'];
};

export const MasterStripMenu = ({ track, position, menuRef, onClose }: MasterStripMenuProps): ReactElement => {
    const actions = useChannelStripActions(track);
    // The surface has taken the focus by now, and remembers the strip to give it back to.
    useEffect(() => {
        if (position.keyboardOpen) {
            focusFirstMenuItem(menuRef.current);
        }
    }, [position, menuRef]);

    return (
        <DawContextMenuSurface
            ref={menuRef}
            x={position.x}
            y={position.y}
            anchorY="auto"
            onClose={onClose}
            onClick={(event) => event.stopPropagation()}
            onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
            }}
            onKeyDown={handleMenuArrowKeys}
            className="min-w-[160px]"
            role="menu"
            aria-label="Master channel actions"
        >
            <StripCheckOption
                label="Mute"
                checked={track.muted}
                onClick={() => {
                    actions.toggleMute();
                    onClose();
                }}
            />
        </DawContextMenuSurface>
    );
};
