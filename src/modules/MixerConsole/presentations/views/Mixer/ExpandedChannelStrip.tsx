import { type MouseEvent, type ReactElement, useRef, useState } from 'react';

import { cn } from '#/utils/Styles/cn';
import { handleRovingRowKeyDown } from '#/utils/UI/rovingRowKeyboard';
import { useContextMenuDismiss } from '#/utils/UI/useContextMenuDismiss';

import { type Track } from '../../../models/TrackViewTypes';
import { useChannelStripActions } from '../../hooks/useChannelStripActions';

import { DeviceChainSection } from './DeviceChainSection';
import { ChannelStripContextMenu } from './expandedChannelStrip/ChannelStripContextMenu';
import { ChannelStripHeader } from './expandedChannelStrip/ChannelStripHeader';
import { ChannelStripToggles } from './expandedChannelStrip/ChannelStripToggles';
import { ChannelStripValueControls } from './expandedChannelStrip/ChannelStripValueControls';
import { ChannelValueMenus } from './expandedChannelStrip/ChannelValueMenu';
import { useChannelValueMenus } from './expandedChannelStrip/useChannelValueMenu';
import { getHiddenChannelClass } from './HiddenChannelBadge';
import { IOSection } from './IOSection';
import { MidiFxSection } from './MidiFxSection';
import { SendsSection } from './SendsSection';

type MixerMenu = { x: number; y: number } | null;

export type ExpandedChannelStripProps = {
    track: Track;
    isSelected: boolean;
    /** Whether this strip is the mixer grid's single Tab stop. */
    isTabStop?: boolean;
    widthClass: string;
};

export const ExpandedChannelStrip = ({
    track,
    isSelected,
    isTabStop = false,
    widthClass,
}: ExpandedChannelStripProps): ReactElement => {
    const actions = useChannelStripActions(track);
    const [ctxMenu, setCtxMenu] = useState<MixerMenu>(null);
    const [isRenaming, setIsRenaming] = useState(false);
    const ctxRef = useRef<HTMLDivElement>(null);
    const valueMenus = useChannelValueMenus(track, actions, () => setCtxMenu(null));
    useContextMenuDismiss(ctxRef, () => setCtxMenu(null));

    const handleContextMenu = (event: MouseEvent<HTMLDivElement>): void => {
        event.preventDefault();
        event.stopPropagation();
        valueMenus.gain.closeMenu();
        setCtxMenu({ x: event.clientX, y: event.clientY });
    };

    return (
        <div
            className={cn(
                'flex shrink-0 flex-col items-center gap-1.5 rounded-lg bg-card p-2',
                widthClass,
                'border border-border-soft border-t-[var(--color-light-edge)] shadow-[0_1px_2px_rgba(0,0,0,0.4),inset_0_1px_0_rgba(255,255,255,0.03)]',
                isSelected && 'ring-1 ring-ring border-transparent',
                getHiddenChannelClass(track.hidden),
                'outline-none focus-visible:ring-1 focus-visible:ring-border-focus/70'
            )}
            onClick={actions.select}
            onKeyDown={(event) => handleRovingRowKeyDown(event, 'horizontal', actions.select)}
            onContextMenu={handleContextMenu}
            role="row"
            tabIndex={isTabStop ? 0 : -1}
            aria-selected={isSelected}
            aria-label={`${track.name} channel`}
            data-testid={`channel-${track.id}`}
        >
            <ChannelStripHeader
                track={track}
                rename={actions.rename}
                isRenaming={isRenaming}
                setIsRenaming={setIsRenaming}
            />
            <ChannelStripToggles track={track} actions={actions} />
            <ChannelStripValueControls
                track={track}
                actions={actions}
                gainMenu={valueMenus.gain}
                panMenu={valueMenus.pan}
            />
            {/* MIDI FX */}
            <MidiFxSection track={track} />
            {/* Devices — contained with scroll */}
            <DeviceChainSection track={track} />
            {/* Sends */}
            <SendsSection track={track} />
            {/* I/O */}
            <IOSection track={track} />
            {ctxMenu ? (
                <ChannelStripContextMenu
                    track={track}
                    actions={actions}
                    position={ctxMenu}
                    menuRef={ctxRef}
                    onClose={() => setCtxMenu(null)}
                    onRename={() => setIsRenaming(true)}
                />
            ) : null}
            <ChannelValueMenus trackName={track.name} gain={valueMenus.gain} pan={valueMenus.pan} />
        </div>
    );
};
