import { type MouseEvent, type ReactElement, useRef, useState } from 'react';

import { Fader } from '#/components/daw/Fader';
import { MixerStripValue } from '#/components/daw/MixerStripValue';
import { Row, Stack } from '#/components/layout';
import { FADER_MAX_GAIN, formatGainDb } from '#/utils/audioLevelLaw';
import { handleRovingRowKeyDown } from '#/utils/UI/rovingRowKeyboard';
import { useContextMenuDismiss } from '#/utils/UI/useContextMenuDismiss';

import { type Track } from '../../../models/TrackViewTypes';
import { useChannelStripActions } from '../../hooks/useChannelStripActions';
import { useTracks } from '../../hooks/useTracks';

import { ChannelStripContextMenu } from './expandedChannelStrip/ChannelStripContextMenu';
import { ChannelStripName, describeStripKind } from './expandedChannelStrip/ChannelStripName';
import { ChannelStripMuteSolo } from './expandedChannelStrip/ChannelStripToggles';
import { ChannelValueMenus } from './expandedChannelStrip/ChannelValueMenu';
import { type ChannelValueMenuController, useChannelValueMenus } from './expandedChannelStrip/useChannelValueMenu';
import { HiddenChannelBadge } from './HiddenChannelBadge';
import { type ChannelStripWidth, MixerStripFrame } from './MixerStripFrame';

type MixerMenu = { x: number; y: number } | null;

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
                <MixerStripValue>{formatGainDb(actions.displayGain)}</MixerStripValue>
            </Row>
        </>
    );
}

const VcaAssignedTracksList = ({
    trackId,
    assignedTracks,
}: {
    trackId: string;
    assignedTracks: readonly Track[];
}): ReactElement => (
    <Stack gap={1} className="w-full">
        <span className="text-[9px] font-medium uppercase tracking-wider text-muted-foreground">Assigned</span>
        <div
            role="region"
            aria-label="Assigned tracks"
            // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- allow keyboard users to focus and scroll the overflow region
            tabIndex={assignedTracks.length > 0 ? 0 : undefined}
            className="max-h-24 overflow-y-auto overscroll-contain outline-none focus-visible:ring-1 focus-visible:ring-border-focus"
        >
            <div role="list" data-testid={`vca-assigned-tracks-${trackId}`} className="flex flex-col gap-0.5">
                {assignedTracks.length === 0 ? (
                    <span className="text-[9px] text-muted-foreground">None</span>
                ) : (
                    assignedTracks.map((member) => (
                        <div
                            key={member.id}
                            role="listitem"
                            className="flex shrink-0 items-center gap-1 truncate text-[9px] text-card-foreground"
                            title={member.name}
                        >
                            <span
                                className="size-1.5 shrink-0 rounded-full"
                                style={{ backgroundColor: member.color }}
                                aria-hidden="true"
                            />
                            <span className="truncate">{member.name}</span>
                        </div>
                    ))
                )}
            </div>
        </div>
    </Stack>
);

/**
 * Purpose-built reduced mixer strip for canonical VCA control tracks.
 *
 * VCA tracks scale assigned members rather than passing audio, so this strip
 * intentionally omits audio-only controls (meters, pan, arm/monitoring,
 * MIDI FX, device slots, sends, and I/O routing) and shows only color, name,
 * mute/solo, unity-default fader with its readout, and assigned member tracks.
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
        <MixerStripFrame
            width={width}
            selected={isSelected}
            trackColor={track.color}
            side={<VcaAssignedTracksList trackId={track.id} assignedTracks={assignedTracks} />}
            onClick={actions.select}
            onKeyDown={(event) => handleRovingRowKeyDown(event, 'horizontal', actions.select)}
            onContextMenu={handleContextMenu}
            tabIndex={isTabStop ? 0 : -1}
            aria-label={`${track.name} VCA channel`}
            data-testid={`channel-${track.id}`}
            data-strip-kind="vca"
        >
            <Row justify="center" shrink={false} className="h-[25px]">
                <span className="text-[11px] leading-[14px] text-text-tertiary">VCA</span>
            </Row>
            <VcaFaderSection track={track} actions={actions} menu={valueMenus.gain} />
            <ChannelStripMuteSolo track={track} actions={actions} />
            <ChannelStripName
                name={track.name}
                title={`${track.name}, ${describeStripKind(track, tracks)}`}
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
            <ChannelValueMenus trackName={track.name} gain={valueMenus.gain} />
        </MixerStripFrame>
    );
};
