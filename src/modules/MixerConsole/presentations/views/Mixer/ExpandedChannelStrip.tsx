import { type KeyboardEvent, type MouseEvent, type ReactElement, useState } from 'react';

import { handleRovingRowKeyDown } from '#/utils/UI/rovingRowKeyboard';

import { type Track } from '../../../models/TrackViewTypes';
import { useChannelStripActions } from '../../hooks/useChannelStripActions';
import { useSilentWord } from '../../hooks/useSilentWord';
import { useTracks } from '../../hooks/useTracks';
import { useWorkspaceState } from '../../hooks/useWorkspaceState';

import { ChannelStripContextMenu } from './expandedChannelStrip/ChannelStripContextMenu';
import { ChannelStripName, describeStripKind } from './expandedChannelStrip/ChannelStripName';
import { ChannelStripSections } from './expandedChannelStrip/ChannelStripSections';
import { ChannelStripMuteSolo, describeUnseenMarks } from './expandedChannelStrip/ChannelStripToggles';
import { ChannelStripValueControls } from './expandedChannelStrip/ChannelStripValueControls';
import { ChannelValueMenus } from './expandedChannelStrip/ChannelValueMenu';
import { useChannelValueMenus } from './expandedChannelStrip/useChannelValueMenu';
import { useStripMenu } from './expandedChannelStrip/useStripMenu';
import { type ChannelStripWidth, MixerStripFrame } from './MixerStripFrame';

export type ExpandedChannelStripProps = {
    track: Track;
    isSelected: boolean;
    /** Whether this strip is the mixer grid's single Tab stop. */
    isTabStop?: boolean;
    width: ChannelStripWidth;
};

type ShownSections = Pick<
    ReturnType<typeof useWorkspaceState>,
    'mixerInsertsShown' | 'mixerSendsShown' | 'mixerRoutingShown'
>;

/** The sections beside the fader, or nothing on a mixer that shows none. */
function stripSections(track: Track, shown: ShownSections): ReactElement | undefined {
    const { mixerInsertsShown, mixerSendsShown, mixerRoutingShown } = shown;
    if (!mixerInsertsShown && !mixerSendsShown && !mixerRoutingShown) {
        return undefined;
    }
    return (
        <ChannelStripSections
            track={track}
            inserts={mixerInsertsShown}
            sends={mixerSendsShown}
            routing={mixerRoutingShown}
        />
    );
}

export const ExpandedChannelStrip = ({
    track,
    isSelected,
    isTabStop = false,
    width,
}: ExpandedChannelStripProps): ReactElement => {
    const actions = useChannelStripActions(track);
    const { tracks } = useTracks();
    const workspace = useWorkspaceState();
    const stripMenu = useStripMenu();
    const [isRenaming, setIsRenaming] = useState(false);
    const valueMenus = useChannelValueMenus(track, actions, stripMenu.close);
    const silent = useSilentWord(track.id);

    const kind = describeStripKind(track, tracks);
    const sections = stripSections(track, workspace);

    const handleContextMenu = (event: MouseEvent<HTMLDivElement>): void => {
        valueMenus.gain.closeMenu();
        stripMenu.openAtPointer(event);
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
        if (stripMenu.openFromKey(event)) {
            valueMenus.gain.closeMenu();
            return;
        }
        handleRovingRowKeyDown(event, 'horizontal', actions.select);
    };
    // A mark the value line has no room for is only read out, so the name's tooltip names it.
    const title = [track.name, kind, ...describeUnseenMarks(track, width)].join(', ');

    return (
        <MixerStripFrame
            width={width}
            selected={isSelected}
            trackColor={track.color}
            description={kind}
            side={sections}
            onClick={actions.select}
            onKeyDown={handleKeyDown}
            onContextMenu={handleContextMenu}
            tabIndex={isTabStop ? 0 : -1}
            aria-label={`${track.name} channel`}
            aria-describedby={silent?.id}
            data-silent={silent ? true : undefined}
            data-testid={`channel-${track.id}`}
        >
            <ChannelStripValueControls
                track={track}
                actions={actions}
                silent={silent}
                width={width}
                gainMenu={valueMenus.gain}
                panMenu={valueMenus.pan}
            />
            <ChannelStripMuteSolo track={track} actions={actions} width={width} />
            <ChannelStripName
                name={track.name}
                title={title}
                rename={actions.rename}
                isRenaming={isRenaming}
                setIsRenaming={setIsRenaming}
            />
            {stripMenu.position ? (
                <ChannelStripContextMenu
                    track={track}
                    actions={actions}
                    position={stripMenu.position}
                    menuRef={stripMenu.menuRef}
                    onClose={stripMenu.close}
                    onRename={() => setIsRenaming(true)}
                />
            ) : null}
            <ChannelValueMenus trackName={track.name} gain={valueMenus.gain} pan={valueMenus.pan} />
        </MixerStripFrame>
    );
};
