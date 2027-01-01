import { type KeyboardEvent, type MouseEvent, type ReactElement, useId, useRef, useState } from 'react';

import { type DrivenValueHandle } from '#/components/daw/drivenValueHandle';
import { Fader } from '#/components/daw/Fader';
import { FADER_MAX_GAIN, formatGainDb } from '#/utils/audioLevelLaw';
import { cn } from '#/utils/Styles/cn';
import { handleRovingRowKeyDown } from '#/utils/UI/rovingRowKeyboard';
import { withMinusSign } from '#/utils/withMinusSign';

import { type Track } from '../../../models/TrackViewTypes';
import { useChannelStripActions } from '../../hooks/useChannelStripActions';
import { useTracks } from '../../hooks/useTracks';

import { AutomatedStripValue } from './expandedChannelStrip/AutomatedStripValue';
import { ChannelStripContextMenu } from './expandedChannelStrip/ChannelStripContextMenu';
import { ChannelStripName, describeStripKind } from './expandedChannelStrip/ChannelStripName';
import { ArmRow, ChannelStripMuteSolo } from './expandedChannelStrip/ChannelStripToggles';
import { ChannelValueMenus } from './expandedChannelStrip/ChannelValueMenu';
import { type ChannelValueMenuController, useChannelValueMenus } from './expandedChannelStrip/useChannelValueMenu';
import { useKeyStepping } from './expandedChannelStrip/useKeyStepping';
import { useStripMenu } from './expandedChannelStrip/useStripMenu';
import { HiddenChannelBadge } from './HiddenChannelBadge';
import { StripValueLine } from './MixerLevelReadout';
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
    narrow,
}: {
    track: Track;
    actions: ReturnType<typeof useChannelStripActions>;
    menu: ChannelValueMenuController;
    narrow: boolean;
}): ReactElement {
    const { controlRef, onControlContextMenu, onControlKeyDown, invalidate } = menu;
    const descriptionId = useId();
    const drivenFaderRef = useRef<DrivenValueHandle>(null);
    const stepping = useKeyStepping();
    const level = withMinusSign(formatGainDb(actions.displayGain));
    return (
        <>
            <div
                ref={controlRef}
                role="presentation"
                className={cn('flex w-[34px] flex-1 flex-col', narrow ? 'min-h-[47px]' : 'min-h-[70px]')}
                data-testid={`channel-gain-${track.id}`}
                onPointerDown={stepping.onPointerDown}
                onPointerUp={actions.releaseGainAutomation}
                onKeyUp={(event) => {
                    if (stepping.onKeyUp(event)) {
                        actions.releaseGainAutomation();
                    }
                }}
                onBlur={stepping.onBlur}
                onContextMenu={onControlContextMenu}
                onKeyDown={(event) => {
                    stepping.onKeyDown(event);
                    onControlKeyDown(event);
                }}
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
                    aria-describedby={descriptionId}
                    drivenValueRef={drivenFaderRef}
                />
            </div>
            {narrow ? <ArmRow /> : null}
            <StripValueLine marks={<HiddenChannelBadge hidden={track.hidden} trackId={track.id} />}>
                <AutomatedStripValue
                    trackId={track.id}
                    automationMode={track.automationMode}
                    parameter="gain"
                    value={level}
                    baseValue={`${level} dB`}
                    followsPlaying={!actions.isSettingGain && !stepping.isStepping}
                    descriptionId={descriptionId}
                    drivenValueRef={drivenFaderRef}
                    signPlace="open"
                />
            </StripValueLine>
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
            <VcaFaderSection track={track} actions={actions} menu={valueMenus.gain} narrow={width === 'narrow'} />
            <ChannelStripMuteSolo track={track} actions={actions} width={width} />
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
