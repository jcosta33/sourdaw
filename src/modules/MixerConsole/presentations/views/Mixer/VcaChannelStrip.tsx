import { type KeyboardEvent, type MouseEvent, type ReactElement, useState } from 'react';

import { Fader } from '#/components/daw/Fader';
import { MixerStripValue } from '#/components/daw/MixerStripValue';
import { Row } from '#/components/layout';
import { FADER_MAX_GAIN, formatGainDb } from '#/utils/audioLevelLaw';
import { handleRovingRowKeyDown } from '#/utils/UI/rovingRowKeyboard';
import { withMinusSign } from '#/utils/withMinusSign';

import { type Track } from '../../../models/TrackViewTypes';
import { useChannelStripActions } from '../../hooks/useChannelStripActions';
import { useTracks } from '../../hooks/useTracks';

import { ChannelStripContextMenu } from './expandedChannelStrip/ChannelStripContextMenu';
import { ChannelStripName, describeStripKind } from './expandedChannelStrip/ChannelStripName';
import { ChannelStripMuteSolo } from './expandedChannelStrip/ChannelStripToggles';
import { ChannelValueMenus } from './expandedChannelStrip/ChannelValueMenu';
import { type ChannelValueMenuController, useChannelValueMenus } from './expandedChannelStrip/useChannelValueMenu';
import { useStripMenu } from './expandedChannelStrip/useStripMenu';
import { HiddenChannelBadge } from './HiddenChannelBadge';
import { type ChannelStripWidth, MixerStripFrame } from './MixerStripFrame';
import { VcaTrackCount } from './VcaTrackCount';

export type VcaChannelStripProps = {
    track: Track;
    isSelected: boolean;
    /** Whether this strip is the mixer grid's single Tab stop. */
    isTabStop?: boolean;
    width: ChannelStripWidth;
};

function VcaFaderSection({
    track,
    actions,
    menu,
}: {
    track: Track;
    actions: ReturnType<typeof useChannelStripActions>;
    menu: ChannelValueMenuController;
}): ReactElement {
    const { controlRef, onControlContextMenu, onControlKeyDown, invalidate } = menu;
    return (
        <>
            <div
                ref={controlRef}
                role="presentation"
                className="flex min-h-[70px] w-[34px] flex-1 flex-col"
                data-testid={`channel-gain-${track.id}`}
                onPointerUp={actions.releaseGainAutomation}
                onKeyUp={actions.releaseGainAutomation}
                onContextMenu={onControlContextMenu}
                onKeyDown={onControlKeyDown}
            >
                <Fader
                    value={actions.displayGain}
                    onChange={(value, isTransient) => {
                        invalidate();
                        actions.setGain(value, isTransient);
                    }}
                    min={0}
                    max={FADER_MAX_GAIN}
                    valueScale="gain"
                    unityValue={1}
                    step={0.01}
                    fineStep={0.001}
                    defaultValue={1}
                    height="fill"
                    aria-label={`${track.name} gain`}
                />
            </div>
            <Row justify="center" shrink={false} className="h-3.5 gap-[5px]">
                <HiddenChannelBadge hidden={track.hidden} trackId={track.id} />
                <MixerStripValue>{withMinusSign(formatGainDb(actions.displayGain))}</MixerStripValue>
            </Row>
        </>
    );
}

/**
 * Purpose-built reduced mixer strip for canonical VCA control tracks.
 *
 * VCA tracks scale assigned members rather than passing audio, so this strip
 * intentionally omits audio-only controls (meters, pan, arm/monitoring,
 * MIDI FX, device slots, sends, and I/O routing) and shows only color, name,
 * mute/solo, unity-default fader with its readout, and how many tracks it moves.
 */
export const VcaChannelStrip = ({
    track,
    isSelected,
    isTabStop = false,
    width,
}: VcaChannelStripProps): ReactElement => {
    const actions = useChannelStripActions(track);
    const { tracks } = useTracks();
    const assignedTracks = tracks.filter((candidate) => candidate.vcaGroupId === track.id);
    const stripMenu = useStripMenu();
    const [isRenaming, setIsRenaming] = useState(false);
    const valueMenus = useChannelValueMenus(track, actions, stripMenu.close);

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

    return (
        <MixerStripFrame
            width={width}
            selected={isSelected}
            trackColor={track.color}
            onClick={actions.select}
            onKeyDown={handleKeyDown}
            onContextMenu={handleContextMenu}
            tabIndex={isTabStop ? 0 : -1}
            aria-label={`${track.name} VCA channel`}
            data-testid={`channel-${track.id}`}
            data-strip-kind="vca"
        >
            <VcaTrackCount vca={track} assignedTracks={assignedTracks} />
            <VcaFaderSection track={track} actions={actions} menu={valueMenus.gain} />
            <ChannelStripMuteSolo track={track} actions={actions} />
            <ChannelStripName
                name={track.name}
                title={`${track.name}, ${describeStripKind(track, tracks)}`}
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
            <ChannelValueMenus trackName={track.name} gain={valueMenus.gain} />
        </MixerStripFrame>
    );
};
