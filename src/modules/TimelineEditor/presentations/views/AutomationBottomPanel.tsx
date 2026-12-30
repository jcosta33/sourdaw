import { type ReactElement, type ReactNode, type WheelEvent, useEffect, useState, useLayoutEffect } from 'react';

import { ChevronRight, ChevronDown, Trash2 } from 'lucide-react';

import { DawBlockedState } from '#/components/daw/DawBlockedState';
import { DawEmptyState } from '#/components/daw/DawEmptyState';
import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { DawHitArea } from '#/components/daw/DawHitArea';
import { DAW_PANEL_SURFACE_BORDER_WIDTH, DawPanelSurface } from '#/components/daw/DawPanelSurface';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';
import { BeatRulerBar, TimelineChromeSurface } from '#/modules/Arrangement/presentations/views';
import { trackStore, timelineViewStore } from '#/modules/Arrangement/stores';
import { scrollTimelineViewportHorizontallyFromWheel, setAutomationMode } from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { getAutomationLaneCeiling, toggleLaneCollapsed } from '#/modules/Automation/useCases';
import { defaultExternalPluginParameterState, externalPluginParameterStore } from '#/modules/PluginHost/stores';
import { refreshExternalPluginParameters } from '#/modules/PluginHost/useCases';
import { defaultWorkspaceState, workspaceStore } from '#/modules/WorkspaceShell/stores';

import { type AutomationLane } from '../../models/AutomationViewTypes';
import { type EditingTool } from '../../models/EditingTool';
import { type Track } from '../../models/TrackViewTypes';
import { addAutomationLaneWithBaseValue } from '../helpers/addBuiltinAutomationLane';
import { getAutomationParameterOptions, LANE_HEIGHT } from '../helpers/automationViewHelpers';
import { removeAutomationLaneWithUndo } from '../helpers/removeAutomationLaneWithUndo';

import { ARRANGE_FRAME_PADDING } from './arrangementLayout';
import { AutomationAddLaneControl, AutomationModeControl } from './AutomationView/AutomationControls';
import { AutomationLaneRow } from './AutomationView/AutomationLaneRow';
import { AutomationSidebarCell } from './AutomationView/AutomationSidebarCell';

const SPARKLINE_HEIGHT = 24;

type AutomationPanelWorkspaceState = {
    activeTool: EditingTool;
    trackListWidth: number;
    trackListOpen: boolean;
};

type AutomationPanelState = {
    lanes: AutomationLane[];
};

type AutomationTrackState = {
    tracks: Track[];
    selectedTrackId: string | null;
};

type AutomationTimelineState = {
    scrollX: number;
    scrollY: number;
    pixelsPerBeat: number;
    autoScrollEnabled: boolean;
};

/** Reactively track an element's width via ResizeObserver */
function useContainerWidth(element: HTMLDivElement | null): number {
    const [measurement, setMeasurement] = useState<{ element: HTMLDivElement; width: number } | null>(null);
    useLayoutEffect(() => {
        if (!element) {
            return undefined;
        }
        const observer = new ResizeObserver(([entry]) => {
            if (entry) {
                setMeasurement({ element, width: entry.contentRect.width });
            }
        });
        observer.observe(element);
        return () => observer.disconnect();
    }, [element]);
    return measurement?.element === element ? measurement.width : 0;
}

const LaneSparkline = ({
    lane,
    trackColor,
    width,
}: {
    lane: AutomationLane;
    trackColor: string;
    width: number;
}): ReactElement => {
    const color = lane.color ?? trackColor;
    const { points, minValue } = lane;

    // The same derived ceiling the expanded lane row draws against, not the
    // stored scalar: a gain lane saved before the fader widened still records
    // `maxValue: 1`, and normalising by that would draw a point at 1.5 above the
    // top of this box while the expanded view of the same lane draws it inside.
    let pathData: string | null = null;
    if (points.length >= 2) {
        const range = getAutomationLaneCeiling(lane) - minValue;
        pathData = points
            .map((param, index) => {
                const x = (param.beat / (points[points.length - 1]!.beat || 1)) * width;
                const y = SPARKLINE_HEIGHT - ((param.value - minValue) / (range || 1)) * (SPARKLINE_HEIGHT - 4) - 2;
                return `${index === 0 ? 'M' : 'L'} ${x} ${y}`;
            })
            .join(' ');
    }

    return (
        <DawHitArea
            aria-expanded={false}
            aria-label={`Expand ${lane.parameterName} lane`}
            onClick={() => toggleLaneCollapsed(lane.id)}
        >
            <span
                style={{ height: SPARKLINE_HEIGHT }}
                className="relative block w-full bg-surface-base/20 border-b border-border/10 text-left font-normal whitespace-nowrap"
            >
                {/* The name's ground is the lane's, so the curve ends at the name instead of running through it. */}
                <Row as="span" gap={1} className="absolute top-0.5 left-1 z-10 rounded-micro bg-surface-base px-0.5">
                    <ChevronRight className="size-2.5 text-muted-foreground" />
                    <span className="text-[11px] text-text-secondary truncate max-w-[110px]">{lane.parameterName}</span>
                </Row>
                {pathData !== null ? (
                    <svg width={width} height={SPARKLINE_HEIGHT} className="absolute inset-0">
                        <path d={pathData} fill="none" stroke={color} strokeWidth={1} strokeOpacity={0.5} />
                    </svg>
                ) : null}
            </span>
        </DawHitArea>
    );
};

export const AutomationBottomPanel = (): ReactElement => {
    const [container, setContainer] = useState<HTMLDivElement | null>(null);
    const containerWidth = useContainerWidth(container);

    const trackState = useStore<AutomationTrackState>(trackStore, { tracks: [], selectedTrackId: null });
    const autoState = useStore<AutomationPanelState>(automationStore, { lanes: [] });
    const viewState = useStore<AutomationTimelineState>(timelineViewStore, {
        scrollX: 0,
        scrollY: 0,
        pixelsPerBeat: 12,
        autoScrollEnabled: true,
    });
    const ws = useStore<AutomationPanelWorkspaceState>(workspaceStore, defaultWorkspaceState);
    // The picker resolves an external plugin's targets out of this
    // store, and a refresh fills it asynchronously. Subscribing is what redraws
    // the add-lane list when a snapshot lands; without it the list stays at
    // whatever was published before this render and only corrects itself on an
    // unrelated one.
    useStore(externalPluginParameterStore, defaultExternalPluginParameterState);

    const selectedTrackId = trackState.selectedTrackId;
    const selectedTrack = trackState.tracks.find((time) => time.id === selectedTrackId) ?? null;
    const selectedTrackDevices = selectedTrack?.devices;

    // Same currency rule the Inspector's menu applies: a plugin can rename or
    // rescale its parameters from inside its own editor window, so the list this
    // panel offers is re-read when the track it shows changes. A track with no
    // external devices asks the host for nothing.
    useEffect(() => {
        for (const device of selectedTrackDevices ?? []) {
            if (device.externalInstanceId !== undefined) {
                void refreshExternalPluginParameters(device.externalInstanceId);
            }
        }
    }, [selectedTrackDevices]);
    const pixelsPerBeat = viewState.pixelsPerBeat;
    const scrollX = viewState.scrollX;
    const trackListWidth = ws.trackListWidth;
    const trackListOpen = ws.trackListOpen;

    let trackLanes: AutomationLane[] = [];
    if (selectedTrackId) {
        trackLanes = autoState.lanes.filter((length) => length.trackId === selectedTrackId && !length.clipId);
    }

    let availableParams: ReturnType<typeof getAutomationParameterOptions> = [];
    if (selectedTrack) {
        availableParams = getAutomationParameterOptions(
            selectedTrack.id,
            selectedTrack.devices,
            autoState.lanes,
            trackState.tracks
        );
    }

    // Filter out params that already have lanes
    const unusedParams = availableParams.filter(
        (param) => !trackLanes.some((length) => length.parameterId === param.id)
    );

    const automationMode = selectedTrack?.automationMode ?? 'read';
    const trackColor = selectedTrack?.color ?? 'var(--color-palette-steel)';

    const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
        scrollTimelineViewportHorizontallyFromWheel({
            deltaX: event.deltaX,
            deltaY: event.deltaY,
            shiftKey: event.shiftKey,
        });
    };

    const handleAddLane = (paramId: string, paramName: string) => {
        if (!selectedTrackId) {
            return;
        }
        addAutomationLaneWithBaseValue(selectedTrackId, paramId, paramName);
    };

    const handleRemoveLane = (laneId: string) => {
        removeAutomationLaneWithUndo(laneId);
    };

    if (!selectedTrack) {
        return (
            <Row justify="center" className="h-full bg-surface-base/60">
                <div className="mx-4 w-full max-w-sm">
                    <DawBlockedState
                        compact
                        eyebrow="Automation"
                        title="No track selected"
                        description="Select a track to shape its automation curves."
                        summary="Automation lanes attach to a track and expose its volume, pan, and device parameters."
                    />
                </div>
            </Row>
        );
    }

    const renderLaneRows = (): ReactNode => {
        if (trackLanes.length === 0) {
            return (
                <Row justify="center" className="h-full p-4">
                    <div className="w-full max-w-sm">
                        <DawEmptyState
                            compact
                            title="No automation lanes yet"
                            description="Add a lane to shape volume, pan, or device parameters over time."
                            action={<AutomationAddLaneControl params={unusedParams} onAdd={handleAddLane} />}
                        />
                    </div>
                </Row>
            );
        }
        if (containerWidth === 0) {
            return null;
        }
        return trackLanes.map((lane) =>
            lane.collapsed ? (
                <LaneSparkline key={lane.id} lane={lane} trackColor={trackColor} width={containerWidth} />
            ) : (
                <AutomationLaneRow
                    key={lane.id}
                    lane={lane}
                    trackColor={trackColor}
                    pixelsPerBeat={pixelsPerBeat}
                    scrollX={scrollX}
                    containerWidth={containerWidth}
                    onCollapse={trackListOpen ? undefined : () => toggleLaneCollapsed(lane.id)}
                />
            )
        );
    };

    const renderPanelBody = (): ReactElement => {
        // The dock plate's border is already part of the frame inset, so only the rest belongs to the panel.
        const arrangementInset = ARRANGE_FRAME_PADDING - DAW_PANEL_SURFACE_BORDER_WIDTH;
        if (!trackListOpen) {
            return (
                <Stack
                    grow
                    className="min-w-0 overflow-hidden"
                    style={{ paddingLeft: arrangementInset }}
                    ref={setContainer}
                >
                    {/* Right panel — automation lanes aligned with timeline */}
                    {/* Beat ruler for alignment */}
                    <BeatRulerBar showsPlayhead />
                    {/* Lanes area */}
                    <div className="min-h-0 flex-1 overflow-y-auto" onWheel={handleWheel}>
                        {renderLaneRows()}
                    </div>
                </Stack>
            );
        }
        return (
            <div
                className="grid min-h-0 min-w-0 flex-1 overflow-hidden"
                style={{
                    // Beat 1 sits at the arrangement's frame inset past the track list; the dock edge covers part of it.
                    gridTemplateColumns: `${trackListWidth + arrangementInset}px minmax(0,1fr)`,
                    gridTemplateRows: 'auto auto minmax(0,1fr)',
                }}
            >
                {/* Left panel — fixed width matching track list */}
                <AutomationSidebarCell>
                    {/* Track info header */}
                    <DawHeaderBand className="flex min-h-7 items-center gap-2 px-2" compact>
                        <div className="size-2.5 shrink-0 rounded-sm" style={{ backgroundColor: trackColor }} />
                        <span className="min-w-0 flex-1 break-words text-xs font-medium text-foreground">
                            {selectedTrack.name}
                        </span>
                    </DawHeaderBand>
                </AutomationSidebarCell>
                {/* Spacer: same height as track header so row 2 lines up across columns */}
                <TimelineChromeSurface tone="subtle" className="min-h-7" aria-hidden />
                {/* Automation mode selector */}
                <AutomationSidebarCell className="shrink-0 border-b border-border/20 px-2 py-1.5">
                    <AutomationModeControl
                        automationMode={automationMode}
                        laneCount={trackLanes.length}
                        onModeChange={(mode) => setAutomationMode(selectedTrackId!, mode)}
                    />
                </AutomationSidebarCell>
                {/* Beat ruler for alignment — flex filler below matches mode row height */}
                <Stack className="h-full min-w-0 border-b border-border/20">
                    <BeatRulerBar showsPlayhead />
                    <div className="min-h-0 flex-1" aria-hidden />
                </Stack>
                {/* Lane labels with collapse toggle and delete */}
                <AutomationSidebarCell className="min-h-0 overflow-y-auto">
                    {trackLanes.map((lane) => (
                        <Row
                            gap={1}
                            shrink={false}
                            className="px-1.5 border-b border-border/10 group"
                            key={lane.id}
                            style={{ height: lane.collapsed ? SPARKLINE_HEIGHT : LANE_HEIGHT }}
                        >
                            <Row grow gap={1} className="self-start">
                                <Button
                                    variant="bare"
                                    size="bare"
                                    type="button"
                                    className="size-3.5 flex items-center justify-center text-muted-foreground/50 hover:text-foreground transition-colors shrink-0"
                                    onClick={() => toggleLaneCollapsed(lane.id)}
                                    aria-label={lane.collapsed ? 'Expand lane' : 'Collapse lane'}
                                >
                                    {lane.collapsed ? (
                                        <ChevronRight className="size-2.5" />
                                    ) : (
                                        <ChevronDown className="size-2.5" />
                                    )}
                                </Button>
                                <div
                                    className="size-2 rounded-full shrink-0"
                                    style={{ backgroundColor: lane.color ?? trackColor }}
                                />
                                <span className="text-[9px] text-muted-foreground truncate flex-1">
                                    {lane.parameterName}
                                </span>
                                <Button
                                    variant="bare"
                                    size="bare"
                                    type="button"
                                    className="size-3.5 flex items-center justify-center text-muted-foreground hover:text-red-400 transition-colors opacity-0 group-hover:opacity-100 focus-visible:opacity-100 shrink-0"
                                    onClick={() => handleRemoveLane(lane.id)}
                                    aria-label={`Remove ${lane.parameterName} lane`}
                                >
                                    <Trash2 className="size-2.5" />
                                </Button>
                            </Row>
                        </Row>
                    ))}

                    {/* Add lane — inline or picker */}
                    <div className="shrink-0 px-2 py-1.5">
                        <AutomationAddLaneControl params={unusedParams} onAdd={handleAddLane} showAvailableCount />
                    </div>
                </AutomationSidebarCell>
                {/* Right panel — automation lanes aligned with timeline */}
                <Stack className="min-w-0 overflow-hidden" ref={setContainer}>
                    {/* Lanes area */}
                    <div className="min-h-0 flex-1 overflow-y-auto" onWheel={handleWheel}>
                        {renderLaneRows()}
                    </div>
                </Stack>
            </div>
        );
    };

    return (
        <DawPanelSurface className="flex flex-row min-h-0 overflow-hidden bg-surface-base/50">
            {renderPanelBody()}
        </DawPanelSurface>
    );
};
