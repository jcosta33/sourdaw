import { type ReactElement } from 'react';

import {
    Circle,
    ChevronRight,
    ChevronDown,
    Folder,
    Music,
    AudioLines,
    Radio,
    Monitor,
    Drum,
    Snowflake,
    AlertCircle,
} from 'lucide-react';

import { DawHierarchyRow } from '#/components/daw/DawHierarchyRow';
import { DawMeterBar } from '#/components/daw/DawMeterBar';
import { LatchButton } from '#/components/daw/LatchButton';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipTrigger, TooltipContent } from '#/components/ui/tooltip';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { hasPadOutputHost } from '#/modules/AudioEngine/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { preferencesStore } from '#/modules/Preferences/stores';
import { cn } from '#/utils/Styles/cn';

import { getTimelineTrackHeight } from '../../models/TimelineTrackExtent';
import { type Track, type InputMonitoring } from '../../models/Track';
import { getTimelineTrackHeightScale } from '../../stores/timelineTrackHeightPreference';
import { timelineViewStore } from '../../stores/timelineViewStore';
import { toggleFolderCollapse } from '../../useCases/folder/toggleFolderCollapse';
import { setInputMonitoring } from '../../useCases/setTrackGainPan/setInputMonitoring';
import { soloTrack } from '../../useCases/toggleTrackState/soloTrack';
import { soloTrackExclusive } from '../../useCases/toggleTrackState/soloTrackExclusive';
import { INPUT_MONITORING_CYCLE } from '../../useCases/toggleTrackState/toggleInputMonitoring';
import { toggleVariationLanes } from '../../useCases/toggleTrackState/toggleVariationLanes';
import { useTrackMuteToggle } from '../hooks/useTrackMuteToggle';

import { TrackContextMenu } from './TrackContextMenu';
import { getHiddenTrackRowClass, HiddenTrackBadge } from './TrackHeader/HiddenTrackBadge';
import { InlineTrackName } from './TrackHeader/InlineTrackName';
import { InputSelector } from './TrackHeader/InputSelector';
import { LevainLoadingSpinner } from './TrackHeader/LevainLoadingSpinner';
import { ResizeHandle } from './TrackHeader/ResizeHandle';
import { TrackLevelIndicator } from './TrackHeader/TrackLevelIndicator';
import { VariationLanesButton } from './TrackHeader/VariationLanesButton';

const TRACK_KIND_ICON: Record<string, typeof Music> = {
    audio: AudioLines,
    midi: Music,
    bus: Radio,
    master: Monitor,
};

// At 175px a top-level identity with a 16px name and its main controls can fit.
// Above that floor, the name contributes at least 16px before the controls wrap.
// Narrow headers use 20px bands at 70px and 24px bands from 80px,
// with a 16px input, gaps, and room for resize and focus indicators.
const MIN_STACKED_HEADER_HEIGHT = 70;
const MIN_REGULAR_STACKED_HEADER_HEIGHT = 80;

const COMPACT_HEADER_CLASSES = {
    rows: '@max-[175px]/track-header:grid-rows-[16px_20px_20px]',
    meter: '@max-[271px]/track-header:[&>canvas]:!h-5',
    color: '@max-[271px]/track-header:h-5',
    actions: '@max-[175px]/track-header:[&>button]:size-5',
};
const REGULAR_HEADER_CLASSES = {
    rows: '@max-[175px]/track-header:grid-rows-[16px_24px_24px]',
    meter: '',
    color: '',
    actions: '@max-[175px]/track-header:[&>button]:size-6',
};

const NON_REFLOWING_HEADER = {
    container: '',
    row: '',
    identity: '',
    nameWrapper: 'contents',
    selectorWrapper: 'contents',
    controlsWrapper: 'contents',
};
const TOP_LEVEL_HEADER = {
    container: '@container/track-header',
    row: 'flex-wrap content-center @min-[175px]/track-header:@max-[251px]/track-header:has-[select]:gap-y-0.5 @min-[175px]/track-header:@max-[251px]/track-header:has-[select]:pb-1.5',
    identity: 'min-w-min flex-[1_1_min-content] @max-[175px]/track-header:min-w-0',
    nameWrapper: 'flex min-w-4 flex-1 [container-type:inline-size] @max-[175px]/track-header:min-w-0',
    selectorWrapper:
        'contents @min-[175px]/track-header:@max-[251px]/track-header:has-[select]:order-first @min-[175px]/track-header:@max-[251px]/track-header:has-[select]:flex @min-[175px]/track-header:@max-[251px]/track-header:has-[select]:basis-full',
    controlsWrapper: 'ml-auto shrink-0 @max-[175px]/track-header:contents',
};
const NESTED_HEADER = {
    ...TOP_LEVEL_HEADER,
    row: 'flex-wrap content-center @min-[175px]/track-header:@max-[271px]/track-header:has-[select]:gap-y-0.5 @min-[175px]/track-header:@max-[271px]/track-header:has-[select]:pb-1.5',
    selectorWrapper:
        'contents @min-[175px]/track-header:@max-[271px]/track-header:has-[select]:order-first @min-[175px]/track-header:@max-[271px]/track-header:has-[select]:flex @min-[175px]/track-header:@max-[271px]/track-header:has-[select]:basis-full',
};

function getResponsiveHeaderClasses(track: Track, trackHeight: number) {
    if ((track.kind !== 'audio' && track.kind !== 'midi') || trackHeight < MIN_STACKED_HEADER_HEIGHT) {
        return NON_REFLOWING_HEADER;
    }
    return track.parentId ? NESTED_HEADER : TOP_LEVEL_HEADER;
}

function getHeaderLayoutClasses(track: Track, trackHeight: number) {
    const bands = trackHeight < MIN_REGULAR_STACKED_HEADER_HEIGHT ? COMPACT_HEADER_CLASSES : REGULAR_HEADER_CLASSES;
    const responsive = getResponsiveHeaderClasses(track, trackHeight);
    return {
        container: responsive.container,
        outerRow: cn(
            'h-full px-2 @max-[240px]/track-header:px-1 @max-[175px]/track-header:grid @max-[175px]/track-header:grid-cols-[minmax(0,1fr)_auto] @max-[175px]/track-header:content-start @max-[175px]/track-header:gap-y-0.5 @max-[175px]/track-header:pt-0.5',
            responsive.row,
            bands.rows
        ),
        identity: cn(
            track.parentId && 'pl-5',
            responsive.identity,
            bands.meter,
            '@max-[175px]/track-header:col-start-1 @max-[175px]/track-header:row-start-2'
        ),
        nameWrapper: responsive.nameWrapper,
        selectorWrapper: responsive.selectorWrapper,
        controlsWrapper: responsive.controlsWrapper,
        color: bands.color,
        actions: bands.actions,
    };
}

const INPUT_MONITORING_LABEL: Record<InputMonitoring, string> = {
    auto: 'Auto',
    on: 'On',
    off: 'Off',
};

type TrackHeaderProps = {
    track: Track;
    isSelected: boolean;
};

type HeaderLayout = ReturnType<typeof getHeaderLayoutClasses>;
type HeaderState = { track: Track; isSelected: boolean; trackHeight: number; freezeErrorContent: ReactElement | null };
type ChannelHeaderState = HeaderState & {
    heightScale: number;
    headerLayout: HeaderLayout;
    toggleMute: ReturnType<typeof useTrackMuteToggle>;
};

function getFreezeErrorContent(track: Track): ReactElement | null {
    const freezeErrorMessage =
        track.freezeState.status === 'error' ? track.freezeState.errorMessage || 'Freeze failed. Try again.' : null;
    return freezeErrorMessage ? (
        <Tooltip>
            <TooltipTrigger asChild>
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    aria-label={`Freeze error: ${freezeErrorMessage}`}
                    data-testid="track-freeze-error-badge"
                    className="ml-1 inline-flex items-center gap-0.5 rounded bg-state-danger/20 px-1 text-[8px] font-bold text-state-danger outline-none focus-visible:ring-1 focus-visible:ring-state-danger"
                    onClick={(event) => event.stopPropagation()}
                >
                    <AlertCircle className="size-2.5" aria-hidden="true" />
                    ERROR
                </Button>
            </TooltipTrigger>
            <TooltipContent>{freezeErrorMessage}</TooltipContent>
        </Tooltip>
    ) : null;
}

function FolderTrackHeader({ track, isSelected, trackHeight, freezeErrorContent }: HeaderState): ReactElement {
    const isDrumMachine = hasPadOutputHost(track.devices);
    const FolderIcon = isDrumMachine ? Drum : Folder;

    return (
        <TrackContextMenu track={track}>
            <DawHierarchyRow
                as="div"
                active={isSelected}
                className={cn(
                    'relative shrink-0 border-b border-border-soft px-1 py-0',
                    isSelected ? 'bg-surface-overlay' : '',
                    getHiddenTrackRowClass(track.hidden),
                    isDrumMachine ? 'bg-surface-panel hover:bg-surface-base' : 'bg-surface-tray hover:bg-surface-base'
                )}
                title={track.name}
                titleClassName="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground select-none"
                startSlot={
                    <>
                        <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label={
                                track.collapsed ? `Expand folder ${track.name}` : `Collapse folder ${track.name}`
                            }
                            onClick={(event) => {
                                event.stopPropagation();
                                toggleFolderCollapse(track.id);
                            }}
                            className="size-5 shrink-0"
                        >
                            {track.collapsed ? (
                                <ChevronRight className="size-3" aria-hidden="true" />
                            ) : (
                                <ChevronDown className="size-3" aria-hidden="true" />
                            )}
                        </Button>
                        <FolderIcon
                            className={cn(
                                'size-3 shrink-0',
                                isDrumMachine
                                    ? 'text-[var(--color-accent-blue)]/80'
                                    : 'text-[var(--color-accent-peach)]/70'
                            )}
                            aria-hidden="true"
                        />
                    </>
                }
                endSlot={
                    <>
                        <HiddenTrackBadge hidden={track.hidden} />
                        {freezeErrorContent}
                    </>
                }
                style={{
                    height: trackHeight,
                    boxShadow: isSelected
                        ? 'inset 0 1px 3px rgba(0,0,0,0.5), 0 1px 0 rgba(255,255,255,0.03)'
                        : 'inset 0 1px 0 rgba(255,255,255,0.03)',
                    borderTop: '1px solid rgba(255,255,255,0.04)',
                }}
                role="row"
                aria-selected={isSelected}
            />
        </TrackContextMenu>
    );
}

function FreezeStatus({
    track,
    freezeErrorContent,
}: Pick<HeaderState, 'track' | 'freezeErrorContent'>): ReactElement | null {
    const isFreezing = track.freezeState.status === 'freezing';
    const isStale = track.freezeState.status === 'stale';
    let freezeStateContent = null;
    if (freezeErrorContent) {
        freezeStateContent = freezeErrorContent;
    } else if (isFreezing) {
        freezeStateContent = (
            <Stack gap={1} className="w-16 ml-2" data-testid="track-freezing-badge">
                <span className="text-[8px] font-bold text-primary animate-pulse">FREEZING</span>
                <DawMeterBar
                    value={(track.freezeState.renderProgress ?? 0) * 100}
                    size="sm"
                    fillClassName="bg-primary"
                />
            </Stack>
        );
    } else if (track.frozen) {
        freezeStateContent = (
            <Row gap={1} className="ml-2" data-testid="track-frozen-badge">
                <Snowflake className="size-2.5 text-[var(--color-accent-cyan)]" />
                <span className="text-[9px] text-[var(--color-accent-cyan)] font-bold tracking-tight">FROZEN</span>
                {isStale ? (
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <Row
                                gap={0.5}
                                className="ml-1 px-1 rounded bg-state-warning/30 border border-state-warning/40"
                            >
                                <AlertCircle className="size-2.5 text-state-warning" />
                                <span className="text-[8px] text-state-warning font-bold">STALE</span>
                            </Row>
                        </TooltipTrigger>
                        <TooltipContent>Track content has changed since freezing. Update required.</TooltipContent>
                    </Tooltip>
                ) : null}
            </Row>
        );
    }

    return freezeStateContent;
}

function TrackIdentity({
    track,
    trackHeight,
    headerLayout,
    freezeErrorContent,
}: Pick<ChannelHeaderState, 'track' | 'trackHeight' | 'headerLayout' | 'freezeErrorContent'>): ReactElement {
    const KindIcon = TRACK_KIND_ICON[track.kind];
    return (
        <Row gap={1} grow className={headerLayout.identity}>
            <div
                className={cn('h-6 w-1 shrink-0 rounded-full', headerLayout.color)}
                style={{ backgroundColor: track.color }}
                aria-hidden="true"
            />

            <TrackLevelIndicator trackId={track.id} height={Math.min(trackHeight - 8, 24)} />
            {KindIcon ? <KindIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" /> : null}
            <LevainLoadingSpinner track={track} />
            <div className={headerLayout.nameWrapper}>
                <InlineTrackName track={track} />
            </div>
            <HiddenTrackBadge hidden={track.hidden} />
            <FreezeStatus track={track} freezeErrorContent={freezeErrorContent} />
        </Row>
    );
}

function MonitorButton({ track }: Pick<HeaderState, 'track'>): ReactElement {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <LatchButton
                    active={track.inputMonitoring === 'on'}
                    variant="mint"
                    size="icon-sm"
                    aria-label={`Input monitoring for ${track.name}: ${INPUT_MONITORING_LABEL[track.inputMonitoring]}`}
                    className="font-bold text-[10px]"
                    onClick={(event) => {
                        event.stopPropagation();
                        setInputMonitoring(track.id, INPUT_MONITORING_CYCLE[track.inputMonitoring]);
                    }}
                >
                    {INPUT_MONITORING_LABEL[track.inputMonitoring][0]}
                </LatchButton>
            </TooltipTrigger>
            <TooltipContent side="bottom">
                Input monitoring: {INPUT_MONITORING_LABEL[track.inputMonitoring]}
            </TooltipContent>
        </Tooltip>
    );
}

function ArmButton({ track }: Pick<HeaderState, 'track'>): ReactElement {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <LatchButton
                    active={track.armed}
                    variant="red"
                    size="icon-sm"
                    aria-label={track.armed ? `Disarm ${track.name}` : `Arm ${track.name}`}
                    data-testid={`track-arm-${track.id}`}
                    onClick={(event) => {
                        event.stopPropagation();
                        void executeUserAppAction({
                            type: 'armTrack',
                            payload: { trackId: track.id, armed: !track.armed },
                        });
                    }}
                >
                    <Circle className={cn('size-2.5', track.armed ? 'fill-state-record' : '')} aria-hidden="true" />
                </LatchButton>
            </TooltipTrigger>
            <TooltipContent side="bottom">{track.armed ? 'Disarm' : 'Arm for recording'}</TooltipContent>
        </Tooltip>
    );
}

function MuteButton({ track, toggleMute }: Pick<ChannelHeaderState, 'track' | 'toggleMute'>): ReactElement {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <LatchButton
                    active={track.muted}
                    variant="amber"
                    size="icon-sm"
                    aria-label={track.muted ? `Unmute ${track.name}` : `Mute ${track.name}`}
                    data-testid={`track-mute-${track.id}`}
                    className="font-bold text-[9px]"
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
                    variant="cyan"
                    size="icon-sm"
                    aria-label={track.soloed ? `Unsolo ${track.name}` : `Solo ${track.name}`}
                    data-testid={`track-solo-${track.id}`}
                    className="font-bold text-[9px]"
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

function TrackControls({
    track,
    headerLayout,
    toggleMute,
}: Pick<ChannelHeaderState, 'track' | 'headerLayout' | 'toggleMute'>): ReactElement {
    return (
        <Row gap={1} className={headerLayout.controlsWrapper}>
            <VariationLanesButton
                trackName={track.name}
                pressed={track.showVariationLanes === true}
                onToggle={() => toggleVariationLanes(track.id)}
                className="@max-[175px]/track-header:col-start-2 @max-[175px]/track-header:row-start-2"
            />

            <Row
                gap={1}
                className={cn(
                    '[&>button:focus-visible]:outline-1 [&>button:focus-visible]:outline-solid [&>button:focus-visible]:outline-offset-1 [&>button:focus-visible]:outline-border-focus @max-[175px]/track-header:col-span-2 @max-[175px]/track-header:row-start-3 @max-[175px]/track-header:[&>button]:shrink-0',
                    headerLayout.actions
                )}
            >
                {track.kind === 'audio' || track.kind === 'midi' ? <MonitorButton track={track} /> : null}
                <ArmButton track={track} />
                <MuteButton track={track} toggleMute={toggleMute} />
                <SoloButton track={track} />
            </Row>
        </Row>
    );
}

function ChannelTrackHeader({
    track,
    isSelected,
    trackHeight,
    heightScale,
    headerLayout,
    toggleMute,
    freezeErrorContent,
}: ChannelHeaderState): ReactElement {
    const isStale = track.freezeState.status === 'stale';
    return (
        <TrackContextMenu track={track}>
            <div
                className={cn(
                    'relative flex shrink-0 flex-col border-b border-border-soft cursor-pointer transition-colors duration-fast',
                    headerLayout.container,
                    track.parentId ? 'border-l-2 border-l-white/5' : '',
                    isSelected ? 'bg-surface-base' : 'hover:bg-surface-panel',
                    getHiddenTrackRowClass(track.hidden),
                    isStale ? 'bg-state-warning/10 border-state-warning/20' : ''
                )}
                style={{
                    height: trackHeight,
                    boxShadow: isSelected
                        ? 'inset 0 1px 3px rgba(0,0,0,0.6), 0 1px 0 rgba(255,255,255,0.03)'
                        : 'inset 0 1px 0 rgba(255,255,255,0.03)',
                    borderTop: '1px solid rgba(255,255,255,0.04)',
                }}
                role="row"
                aria-selected={isSelected}
            >
                <Row gap={1} className={headerLayout.outerRow}>
                    <TrackIdentity
                        track={track}
                        trackHeight={trackHeight}
                        headerLayout={headerLayout}
                        freezeErrorContent={freezeErrorContent}
                    />

                    <div className={headerLayout.selectorWrapper}>
                        {track.kind === 'audio' && isSelected ? (
                            <InputSelector
                                trackId={track.id}
                                inputId={track.inputId}
                                className="@max-[175px]/track-header:col-span-2 @max-[175px]/track-header:row-start-1 @max-[175px]/track-header:max-w-full @max-[175px]/track-header:justify-self-start"
                            />
                        ) : null}
                    </div>

                    <TrackControls track={track} headerLayout={headerLayout} toggleMute={toggleMute} />
                </Row>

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
    const headerLayout = getHeaderLayoutClasses(track, trackHeight);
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
            headerLayout={headerLayout}
            toggleMute={toggleMute}
            freezeErrorContent={freezeErrorContent}
        />
    );
};
