import { type MouseEvent, type ReactElement, useRef, useState } from 'react';

import { handleRovingRowKeyDown } from '#/utils/UI/rovingRowKeyboard';
import { useContextMenuDismiss } from '#/utils/UI/useContextMenuDismiss';

import { type Track } from '../../../models/TrackViewTypes';
import { useChannelStripActions } from '../../hooks/useChannelStripActions';
import { useTracks } from '../../hooks/useTracks';
import { useWorkspaceState } from '../../hooks/useWorkspaceState';

import { ChannelStripContextMenu } from './expandedChannelStrip/ChannelStripContextMenu';
import { ChannelStripName, describeStripKind } from './expandedChannelStrip/ChannelStripName';
import { ChannelStripSections } from './expandedChannelStrip/ChannelStripSections';
import { ChannelStripMuteSolo } from './expandedChannelStrip/ChannelStripToggles';
import { ChannelStripValueControls } from './expandedChannelStrip/ChannelStripValueControls';
import { ChannelValueMenus } from './expandedChannelStrip/ChannelValueMenu';
import { useChannelValueMenus } from './expandedChannelStrip/useChannelValueMenu';
import { type ChannelStripWidth, MixerStripFrame } from './MixerStripFrame';

type MixerMenu = { x: number; y: number } | null;

export type ExpandedChannelStripProps = {
    track: Track;
    isSelected: boolean;
    /** Whether this strip is the mixer grid's single Tab stop. */
    isTabStop?: boolean;
    width: ChannelStripWidth;
};

export const ExpandedChannelStrip = ({
    track,
    isSelected,
    isTabStop = false,
    width,
}: ExpandedChannelStripProps): ReactElement => {
    const actions = useChannelStripActions(track);
    const { tracks } = useTracks();
    const { mixerInsertsShown, mixerSendsShown, mixerRoutingShown } = useWorkspaceState();
    const [ctxMenu, setCtxMenu] = useState<MixerMenu>(null);
    const [isRenaming, setIsRenaming] = useState(false);
    const ctxRef = useRef<HTMLDivElement>(null);
    const valueMenus = useChannelValueMenus(track, actions, () => setCtxMenu(null));
    useContextMenuDismiss(ctxRef, () => setCtxMenu(null));

    const kind = describeStripKind(track, tracks);
    const hasSections = mixerInsertsShown || mixerSendsShown || mixerRoutingShown;

    const handleContextMenu = (event: MouseEvent<HTMLDivElement>): void => {
        event.preventDefault();
        event.stopPropagation();
        valueMenus.gain.closeMenu();
        setCtxMenu({ x: event.clientX, y: event.clientY });
    };

    return (
        <MixerStripFrame
            width={width}
            selected={isSelected}
            trackColor={track.color}
            description={kind}
            side={
                hasSections ? (
                    <ChannelStripSections
                        track={track}
                        inserts={mixerInsertsShown}
                        sends={mixerSendsShown}
                        routing={mixerRoutingShown}
                    />
                ) : undefined
            }
            onClick={actions.select}
            onKeyDown={(event) => handleRovingRowKeyDown(event, 'horizontal', actions.select)}
            onContextMenu={handleContextMenu}
            tabIndex={isTabStop ? 0 : -1}
            aria-label={`${track.name} channel`}
            data-testid={`channel-${track.id}`}
        >
            <ChannelStripValueControls
                track={track}
                actions={actions}
                width={width}
                gainMenu={valueMenus.gain}
                panMenu={valueMenus.pan}
            />
            <ChannelStripMuteSolo track={track} actions={actions} />
            <ChannelStripName
                name={track.name}
                title={`${track.name}, ${kind}`}
                rename={actions.rename}
                isRenaming={isRenaming}
                setIsRenaming={setIsRenaming}
            />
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
        </MixerStripFrame>
    );
};
