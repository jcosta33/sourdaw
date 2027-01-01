import { type CSSProperties, type ReactElement } from 'react';

import { ChevronRight, ChevronDown, VolumeX } from 'lucide-react';

import { LatchButton } from '#/components/daw/LatchButton';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipTrigger, TooltipContent } from '#/components/ui/tooltip';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { hostsPadOutputs } from '#/modules/AudioEngine/useCases';
import { preferencesStore } from '#/modules/Preferences/stores';
import { cn } from '#/utils/Styles/cn';
import { parseCssColor } from '#/utils/UI/signalInk';

import { getFolderIndentLevel } from '../../models/FolderIndent';
import { getTimelineTrackHeight } from '../../models/TimelineTrackExtent';
import { type Track } from '../../models/Track';
import { getTimelineTrackHeightScale } from '../../stores/timelineTrackHeightPreference';
import { timelineViewStore } from '../../stores/timelineViewStore';
import { shouldCreateLiveTrackStrip } from '../../stores/trackEligibility';
import { trackStore } from '../../stores/trackStore';
import { toggleFolderCollapse } from '../../useCases/folder/toggleFolderCollapse';
import { soloTrack } from '../../useCases/toggleTrackState/soloTrack';
import { soloTrackExclusive } from '../../useCases/toggleTrackState/soloTrackExclusive';
import { useTrackMuteToggle } from '../hooks/useTrackMuteToggle';

import { TrackContextMenu } from './TrackContextMenu';
import { DisabledTrackBadge } from './TrackHeader/DisabledTrackBadge';
import { getHiddenTrackRowClass, HiddenTrackBadge } from './TrackHeader/HiddenTrackBadge';
import { InlineTrackName } from './TrackHeader/InlineTrackName';
import { LevainLoadingSpinner } from './TrackHeader/LevainLoadingSpinner';
import { ResizeHandle } from './TrackHeader/ResizeHandle';
import { TrackLevelIndicator } from './TrackHeader/TrackLevelIndicator';
import { MoreSlot, ROW_KEY_CLASS, TrackRowActions } from './TrackHeader/TrackRowActions';
import { FreezeStatus, getFreezeErrorContent } from './TrackHeader/TrackRowStatus';

/** The meter's height in a row with room for it, and the space it keeps above and below in a lower one. */
const METER_HEIGHT = 26;
const METER_ROW_MARGIN = 14;
/** A folder row's left padding, and what each folder around it adds. */
const FOLDER_ROW_PADDING = 12;
const FOLDER_INDENT_STEP = 12;

type TrackHeaderProps = {
    track: Track;
    isSelected: boolean;
};

type HeaderState = { track: Track; isSelected: boolean; trackHeight: number; freezeErrorContent: ReactElement | null };
type ChannelHeaderState = HeaderState & {
    heightScale: number;
    toggleMute: ReturnType<typeof useTrackMuteToggle>;
};

/**
 * The track's colour as chosen, which the edge strip and the selected wash mix with the theme's own.
 * One that cannot be read is left out, so their own fallback draws.
 */
function trackColorStyle(color: string): CSSProperties & { '--track-color'?: string } {
    return parseCssColor(color) === null ? {} : { '--track-color': color };
}

/** A folder inside folders indents by them; one at the top keeps the row's own padding. */
function folderIndentStyle(indentLevel: number): CSSProperties & { '--track-indent-level'?: number } {
    if (indentLevel <= 0) {
        return {};
    }
    return {
        paddingLeft: FOLDER_ROW_PADDING + FOLDER_INDENT_STEP * indentLevel,
        '--track-indent-level': indentLevel,
    };
}

function FolderTrackHeader({ track, isSelected, trackHeight, freezeErrorContent }: HeaderState): ReactElement {
    const childCount = useStoreSelector(
        trackStore,
        (state) => state?.tracks.filter((candidate) => candidate.parentId === track.id).length ?? 0
    );
    const childCountLabel = childCount === 1 ? '1 track' : `${String(childCount)} tracks`;
    const indentLevel = useStoreSelector(trackStore, (state) => getFolderIndentLevel(track, state?.tracks ?? []));
    const rowStyle: CSSProperties & { '--track-row-height': string } = {
        height: trackHeight,
        '--track-row-height': `${String(trackHeight)}px`,
        ...folderIndentStyle(indentLevel),
        ...trackColorStyle(track.color),
    };

    return (
        <TrackContextMenu track={track}>
            <div
                className={cn(
                    'track-row-ground track-row-folder relative flex shrink-0 items-center gap-[7px] pr-[9px] pl-3 select-none',
                    getHiddenTrackRowClass(track.hidden),
                    isSelected && 'daw-forced-on'
                )}
                data-selected={isSelected ? true : undefined}
                data-track-menu-anchor
                style={rowStyle}
            >
                {/* The key is wider than the 13px chevron it draws; the negative margins keep the glyph on the row's grid. */}
                <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={track.collapsed ? `Expand folder ${track.name}` : `Collapse folder ${track.name}`}
                    onClick={(event) => {
                        event.stopPropagation();
                        toggleFolderCollapse(track.id);
                    }}
                    className="track-row-chevron -mx-[3.5px] size-5 shrink-0 text-text-tertiary"
                >
                    {track.collapsed ? (
                        <ChevronRight className="size-[13px]" aria-hidden="true" />
                    ) : (
                        <ChevronDown className="size-[13px]" aria-hidden="true" />
                    )}
                </Button>
                <span
                    className={cn(
                        'track-row-title min-w-0 flex-1 truncate text-xs tracking-[0.01em] text-text-secondary',
                        track.disabled && 'text-label-unavailable'
                    )}
                >
                    {track.name}
                </span>
                <DisabledTrackBadge disabled={track.disabled} />
                <HiddenTrackBadge hidden={track.hidden} />
                <FreezeStatus track={track} freezeErrorContent={freezeErrorContent} />
                {track.muted && shouldCreateLiveTrackStrip(track, hostsPadOutputs) ? (
                    <span title="Muted" className="flex shrink-0 text-text-secondary">
                        <VolumeX className="size-3" aria-hidden="true" />
                        <span className="sr-only">Muted</span>
                    </span>
                ) : null}
                {/* One item of the row, so that the button away at rest takes none of the row's gap. */}
                <span className="track-row-tail flex shrink-0 items-center">
                    <MoreSlot track={track} />
                    <span
                        className="track-row-count font-mono text-[11px] tracking-[0.01em] text-text-tertiary"
                        aria-hidden="true"
                    >
                        {childCount}
                    </span>
                </span>
                <span className="sr-only">{childCountLabel}</span>
            </div>
        </TrackContextMenu>
    );
}

function MuteButton({ track, toggleMute }: Pick<ChannelHeaderState, 'track' | 'toggleMute'>): ReactElement {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <LatchButton
                    active={track.muted}
                    variant="mute"
                    size="icon-sm"
                    aria-label={track.muted ? `Unmute ${track.name}` : `Mute ${track.name}`}
                    data-testid={`track-mute-${track.id}`}
                    data-track-key="mute"
                    data-lit={track.muted}
                    className={ROW_KEY_CLASS}
                    onClick={(event) => {
                        event.stopPropagation();
                        void toggleMute();
                    }}
                >
                    M
                </LatchButton>
            </TooltipTrigger>
            <TooltipContent side="bottom">{track.muted ? 'Unmute' : 'Mute'}</TooltipContent>
        </Tooltip>
    );
}

function SoloButton({ track }: Pick<HeaderState, 'track'>): ReactElement {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <LatchButton
                    active={track.soloed}
                    variant="solo"
                    size="icon-sm"
                    aria-label={track.soloed ? `Unsolo ${track.name}` : `Solo ${track.name}`}
                    data-testid={`track-solo-${track.id}`}
                    data-track-key="solo"
                    data-lit={track.soloed}
                    className={ROW_KEY_CLASS}
                    onClick={(event) => {
                        event.stopPropagation();
                        if (event.metaKey || event.ctrlKey) {
                            soloTrack(track.id, !track.soloed);
                        } else {
                            soloTrackExclusive(track.id);
                        }
                    }}
                >
                    S
                </LatchButton>
            </TooltipTrigger>
            <TooltipContent side="bottom">{track.soloed ? 'Unsolo' : 'Solo (⌘+click for additive)'}</TooltipContent>
        </Tooltip>
    );
}

function ChannelTrackHeader({
    track,
    isSelected,
    trackHeight,
    heightScale,
    toggleMute,
    freezeErrorContent,
}: ChannelHeaderState): ReactElement {
    const meterHeight = Math.max(0, Math.floor(Math.min(METER_HEIGHT, trackHeight - METER_ROW_MARGIN)));
    const rowStyle: CSSProperties & { '--track-row-height': string } = {
        height: trackHeight,
        '--track-row-height': `${String(trackHeight)}px`,
        ...trackColorStyle(track.color),
    };

    return (
        <TrackContextMenu track={track}>
            <div
                className={cn(
                    'group/track-row track-row-ground track-row-channel @container/track-header relative isolate flex shrink-0 cursor-pointer items-center gap-2 pr-[9px]',
                    getHiddenTrackRowClass(track.hidden),
                    isSelected && 'daw-forced-on'
                )}
                data-selected={isSelected ? true : undefined}
                data-track-menu-anchor
                style={rowStyle}
            >
                <span aria-hidden="true" className="track-row-strip mr-1 w-0.5 shrink-0 self-stretch" />

                {/* One line, so that a narrow column can order every key and the meter. */}
                <div className="track-row-line flex min-w-0 flex-1 items-center gap-2 self-stretch">
                    <div className="track-row-name flex min-w-0 flex-1 items-center gap-1 overflow-clip [overflow-clip-margin:2px]">
                        <LevainLoadingSpinner track={track} />
                        <InlineTrackName track={track} />
                        <DisabledTrackBadge disabled={track.disabled} />
                        <HiddenTrackBadge hidden={track.hidden} />
                        <FreezeStatus track={track} freezeErrorContent={freezeErrorContent} />
                    </div>
                    <TrackRowActions track={track} />
                    <MuteButton track={track} toggleMute={toggleMute} />
                    <SoloButton track={track} />
                    {track.kind === 'vca' ? null : <TrackLevelIndicator trackId={track.id} height={meterHeight} />}
                </div>

                <ResizeHandle
                    trackId={track.id}
                    trackName={track.name}
                    height={track.height}
                    displayHeight={trackHeight}
                    heightScale={heightScale}
                />
            </div>
        </TrackContextMenu>
    );
}

export const TrackHeader = ({ track, isSelected }: TrackHeaderProps): ReactElement => {
    const toggleMute = useTrackMuteToggle(track.id, track.muted);
    const heightScale = useStoreSelector(preferencesStore, (preferences) =>
        getTimelineTrackHeightScale(preferences?.trackHeight ?? 'normal')
    );
    const heightPreview = useStoreSelector(timelineViewStore, (view) =>
        view?.trackHeightPreview?.trackId === track.id ? view.trackHeightPreview : null
    );
    const trackHeight = getTimelineTrackHeight(track, heightScale, heightPreview);
    const freezeErrorContent = getFreezeErrorContent(track);
    if (track.kind === 'folder') {
        return (
            <FolderTrackHeader
                track={track}
                isSelected={isSelected}
                trackHeight={trackHeight}
                freezeErrorContent={freezeErrorContent}
            />
        );
    }
    return (
        <ChannelTrackHeader
            track={track}
            isSelected={isSelected}
            trackHeight={trackHeight}
            heightScale={heightScale}
            toggleMute={toggleMute}
            freezeErrorContent={freezeErrorContent}
        />
    );
};
