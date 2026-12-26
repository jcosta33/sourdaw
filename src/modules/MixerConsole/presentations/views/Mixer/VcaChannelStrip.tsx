import { type MouseEvent, type ReactElement, useRef, useState } from 'react';

import { Fader } from '#/components/daw/Fader';
import { LatchButton } from '#/components/daw/LatchButton';
import { MixerStripValue } from '#/components/daw/MixerStripValue';
import { Row, Stack } from '#/components/layout';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { FADER_MAX_GAIN, formatGainDb } from '#/utils/audioLevelLaw';
import { cn } from '#/utils/Styles/cn';
import { handleRovingRowKeyDown } from '#/utils/UI/rovingRowKeyboard';
import { useContextMenuDismiss } from '#/utils/UI/useContextMenuDismiss';

import { type Track } from '../../../models/TrackViewTypes';
import { useChannelStripActions } from '../../hooks/useChannelStripActions';
import { useTracks } from '../../hooks/useTracks';

import { ChannelStripContextMenu } from './expandedChannelStrip/ChannelStripContextMenu';
import { ChannelStripHeader } from './expandedChannelStrip/ChannelStripHeader';
import { ChannelValueMenus } from './expandedChannelStrip/ChannelValueMenu';
import { type ChannelValueMenuController, useChannelValueMenus } from './expandedChannelStrip/useChannelValueMenu';
import { getHiddenChannelClass } from './HiddenChannelBadge';

type MixerMenu = { x: number; y: number } | null;

export type VcaChannelStripProps = {
    track: Track;
    isSelected: boolean;
    /** Whether this strip is the mixer grid's single Tab stop. */
    isTabStop?: boolean;
    widthClass: string;
};

const VcaMuteSoloRow = ({
    track,
    actions,
}: {
    track: Track;
    actions: ReturnType<typeof useChannelStripActions>;
}): ReactElement => (
    <Row wrap align="stretch" justify="center" gap={1}>
        <Tooltip>
            <TooltipTrigger asChild>
                <LatchButton
                    active={track.muted}
                    variant="mute"
                    size="icon-sm"
                    aria-label={track.muted ? 'Unmute' : 'Mute'}
                    data-testid={`channel-mute-${track.id}`}
                    className="font-bold focus-visible:[outline:2px_solid_var(--color-state-selection)] focus-visible:outline-offset-1"
                    onClick={(event) => {
                        event.stopPropagation();
                        actions.toggleMute();
                    }}
                >
                    M
                </LatchButton>
            </TooltipTrigger>
            <TooltipContent>{track.muted ? 'Unmute' : 'Mute'}</TooltipContent>
        </Tooltip>

        <Tooltip>
            <TooltipTrigger asChild>
                <LatchButton
                    active={track.soloed}
                    variant="solo"
                    size="icon-sm"
                    aria-label={track.soloed ? 'Unsolo' : 'Solo'}
                    data-testid={`channel-solo-${track.id}`}
                    className="font-bold"
                    onClick={(event) => {
                        event.stopPropagation();
                        actions.toggleSolo(event.metaKey || event.ctrlKey);
                    }}
                >
                    S
                </LatchButton>
            </TooltipTrigger>
            <TooltipContent>{track.soloed ? 'Unsolo' : 'Solo (⌘ click for additive)'}</TooltipContent>
        </Tooltip>
    </Row>
);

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
        <Stack align="center" gap={1} className="w-full py-1">
            <div
                ref={controlRef}
                role="presentation"
                className="flex h-32 w-[34px] shrink-0 flex-col"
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
            <MixerStripValue>{formatGainDb(actions.displayGain)} dB</MixerStripValue>
        </Stack>
    );
}

const VcaAssignedTracksList = ({
    trackId,
    assignedTracks,
}: {
    trackId: string;
    assignedTracks: readonly Track[];
}): ReactElement => (
    <Stack gap={1} className="mt-auto w-full border-t border-border-soft/60 pt-1.5">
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
 * mute/solo, unity-default fader with dB readout, and assigned member tracks.
 */
export const VcaChannelStrip = ({
    track,
    isSelected,
    isTabStop = false,
    widthClass,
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
        <div
            className={cn(
                'flex shrink-0 flex-col items-center gap-1.5 rounded-lg bg-card p-2',
                widthClass,
                'border border-border-soft border-t-[var(--color-light-edge)] shadow-[0_1px_2px_rgba(0,0,0,0.4),inset_0_1px_0_rgba(255,255,255,0.03)]',
                isSelected && 'ring-1 ring-ring border-transparent',
                getHiddenChannelClass(track.hidden),
                'outline-none focus-visible:ring-1 focus-visible:ring-border-focus'
            )}
            onClick={actions.select}
            onKeyDown={(event) => handleRovingRowKeyDown(event, 'horizontal', actions.select)}
            onContextMenu={handleContextMenu}
            role="row"
            tabIndex={isTabStop ? 0 : -1}
            aria-selected={isSelected}
            aria-label={`${track.name} VCA channel`}
            data-testid={`channel-${track.id}`}
            data-strip-kind="vca"
        >
            <ChannelStripHeader
                track={track}
                rename={actions.rename}
                isRenaming={isRenaming}
                setIsRenaming={setIsRenaming}
            />
            <VcaMuteSoloRow track={track} actions={actions} />
            <VcaFaderSection track={track} actions={actions} menu={valueMenus.gain} />
            <VcaAssignedTracksList trackId={track.id} assignedTracks={assignedTracks} />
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
        </div>
    );
};
