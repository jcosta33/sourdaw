import { type ReactElement, useState, useEffect, useRef } from 'react';

import { Eye, EyeOff, Plus, Trash2 } from 'lucide-react';

import { DawEmptyState } from '#/components/daw/DawEmptyState';
import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { DawMenuSectionLabel, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { useStore } from '#/infra/store/useStore';
import { trackStore } from '#/modules/Arrangement/stores';
import { getAutomationDeviceDescriptor, getDeviceAutomationUnavailableReason } from '#/modules/Arrangement/useCases';
import { automationStore } from '#/modules/Automation/stores';
import { toggleAutomationVisibility } from '#/modules/Automation/useCases';
import { executeUserAppAction, executeUserAppActionBatch } from '#/modules/Command/useCases';
import { externalPluginParameterStore, defaultExternalPluginParameterState } from '#/modules/PluginHost/stores';
import { refreshExternalPluginParameters } from '#/modules/PluginHost/useCases';
import { captureProjectTransitionAuthority } from '#/modules/Project/useCases';
import { createDeviceAutomationTargetId, resolveDeviceAutomationTargetIndex } from '#/utils/automationDeviceTarget';
import { cn } from '#/utils/Styles/cn';
import { MENU_ENTRY_CLASS_NAME, MENU_ENTRY_TONE_CLASS_NAME, MENU_PANEL_CLASS_NAME } from '#/utils/Styles/menuShape';
import { READABLE_WHEN_UNAVAILABLE_CLASS_NAME } from '#/utils/Styles/readableText';

import { type Track } from '../../../models/TrackViewTypes';
import { SurfaceCard } from '../../components/Inspector/SurfaceCard';
import { buildMissingBuiltinBaseValueAction } from '../../helpers/addBuiltinAutomationLane';
import { findEquivalentAutomationLane } from '../../helpers/automationViewHelpers';
import { removeAutomationLaneWithUndo } from '../../helpers/removeAutomationLaneWithUndo';

import { InspectorFoldRow } from './InspectorFoldRow';

type TrackAutomationSectionProps = {
    track: Track;
};

type TrackAutomationState = {
    lanes: Array<{
        id: string;
        trackId: string;
        clipId?: string;
        parameterId: string;
        parameterName: string;
        visible: boolean;
    }>;
};

function existingLane(parameterId: string, lanes: TrackAutomationState['lanes'], track: Track) {
    const exact = lanes.find((lane) => lane.parameterId === parameterId);
    if (exact || parameterId === 'gain' || parameterId === 'pan') {
        return exact;
    }
    return findEquivalentAutomationLane(parameterId, lanes, track.devices, track.id);
}

function hasCurrentTarget(parameterId: string, devices: Track['devices']): boolean {
    if (parameterId === 'gain' || parameterId === 'pan') {
        return true;
    }
    return (
        resolveDeviceAutomationTargetIndex(parameterId, devices, (device, paramId) => {
            // The menu names a specific device instance. A legacy type match
            // cannot take over when that instance disappears.
            if (createDeviceAutomationTargetId(device.id, paramId) !== parameterId) {
                return false;
            }
            const descriptor = getAutomationDeviceDescriptor(device.type, device.externalInstanceId);
            return descriptor?.parameters.some((param) => param.id === paramId && param.automatable) ?? false;
        }) >= 0
    );
}

function unavailableReason(parameterId: string, devices: Track['devices']): string | undefined {
    if (parameterId === 'gain' || parameterId === 'pan') {
        return undefined;
    }
    return getDeviceAutomationUnavailableReason(parameterId, devices);
}

function describeLaneCount(count: number): string {
    if (count === 0) {
        return 'None';
    }
    return count === 1 ? '1 lane' : `${count} lanes`;
}

const TrackAutomation = ({ track }: TrackAutomationSectionProps): ReactElement => {
    const [menuAuthority, setMenuAuthority] = useState<ReturnType<typeof captureProjectTransitionAuthority> | null>(
        null
    );
    const showAutoMenu = menuAuthority !== null;
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const [addedLaneId, setAddedLaneId] = useState<string | null>(null);
    const addedLaneLabelRef = useRef<HTMLSpanElement>(null);

    const autoState = useStore<TrackAutomationState>(automationStore, { lanes: [] });
    // External plugin parameters resolve out of this store, and a refresh fills
    // it asynchronously. Subscribing is what redraws the menu when one lands.
    useStore(externalPluginParameterStore, defaultExternalPluginParameterState);

    const trackLanes = autoState.lanes.filter((lane) => lane.trackId === track.id && !lane.clipId);
    const unsupportedClipLanes = autoState.lanes.flatMap((lane) => {
        if (lane.trackId !== track.id || !lane.clipId) {
            return [];
        }
        const reason = unavailableReason(lane.parameterId, track.devices);
        return reason ? [{ lane, reason }] : [];
    });

    useEffect(() => {
        addedLaneLabelRef.current?.scrollIntoView({ block: 'nearest' });
    }, [addedLaneId]);

    const addLane = async (parameterId: string, parameterName: string): Promise<void> => {
        if (!menuAuthority || pending) {
            return;
        }
        setMenuAuthority(null);
        setPending(true);
        setError('');
        const laneId = `auto-${crypto.randomUUID()}`;
        const currentLanes = () =>
            (automationStore.value?.lanes ?? []).filter((lane) => lane.trackId === track.id && !lane.clipId);
        const canAdd = () => {
            const currentTrack = trackStore.value?.tracks.find((candidate) => candidate.id === track.id);
            return (
                menuAuthority.isCurrent() &&
                currentTrack !== undefined &&
                hasCurrentTarget(parameterId, currentTrack.devices) &&
                !existingLane(
                    parameterId,
                    currentLanes().filter((lane) => lane.id !== laneId),
                    currentTrack
                )
            );
        };
        try {
            const currentTrack = trackStore.value?.tracks.find((candidate) => candidate.id === track.id);
            let baseAction: ReturnType<typeof buildMissingBuiltinBaseValueAction> = null;
            if (currentTrack) {
                baseAction = buildMissingBuiltinBaseValueAction({
                    trackId: track.id,
                    parameterId,
                    track: currentTrack,
                });
            }
            const addLaneAction = {
                type: 'addAutomationLane' as const,
                payload: { trackId: track.id, parameterId, parameterName, laneId },
            };
            if (baseAction) {
                await executeUserAppActionBatch([baseAction, addLaneAction], {
                    shouldExecute: canAdd,
                    groupLabel: `Add ${parameterName} automation lane`,
                });
            } else {
                await executeUserAppAction(addLaneAction, { shouldExecute: canAdd, shouldCommit: canAdd });
            }
            const settled = menuAuthority.isCurrent() && existingLane(parameterId, currentLanes(), track);
            if (settled) {
                setAddedLaneId(settled.id);
            } else {
                setError(`Could not add ${parameterName}. Check the target and project locks, then try again.`);
            }
        } catch (error_) {
            const reason = error_ instanceof Error ? error_.message : 'The edit failed.';
            setError(`Could not add ${parameterName}. ${reason} Check the target and try again.`);
        } finally {
            setPending(false);
        }
    };

    const parameterButton = (parameterId: string, label: string, parameterName = label, reason?: string) => {
        const existing = existingLane(parameterId, trackLanes, track);
        return (
            <Button
                key={parameterId}
                variant="bare"
                size="bare"
                type="button"
                role="menuitem"
                className={cn(
                    MENU_ENTRY_CLASS_NAME,
                    MENU_ENTRY_TONE_CLASS_NAME,
                    'flex w-full items-center justify-start gap-2 text-left hover:bg-accent/50'
                )}
                disabled={Boolean(existing) || Boolean(reason) || pending}
                onClick={() => {
                    void addLane(parameterId, parameterName);
                }}
            >
                <span className="min-w-0 whitespace-normal">
                    {label}
                    {reason ? (
                        <span className={cn('block text-[10px]', READABLE_WHEN_UNAVAILABLE_CLASS_NAME)}>
                            Unavailable: {reason}
                        </span>
                    ) : null}
                </span>
                {existing ? (
                    <span
                        className={cn('ml-auto text-[9px]', READABLE_WHEN_UNAVAILABLE_CLASS_NAME)}
                        title={existing.parameterName}
                    >
                        Existing lane
                    </span>
                ) : null}
            </Button>
        );
    };

    // Opening the menu is the moment the metadata has to be current: a plugin
    // can rename or rescale its parameters from inside its own editor window,
    // and the snapshot taken at load would keep offering the old ones.
    useEffect(() => {
        if (!showAutoMenu) {
            return;
        }
        for (const device of track.devices) {
            if (device.externalInstanceId !== undefined) {
                void refreshExternalPluginParameters(device.externalInstanceId);
            }
        }
    }, [showAutoMenu, track.devices]);

    return (
        <InspectorFoldRow name="Automation" value={describeLaneCount(trackLanes.length)}>
            <DawHeaderBand
                compact
                placement="inPanel"
                title="Automation"
                actions={
                    <Popover
                        open={showAutoMenu}
                        onOpenChange={(open) => setMenuAuthority(open ? captureProjectTransitionAuthority() : null)}
                    >
                        <PopoverTrigger asChild>
                            <Button
                                variant="ghost"
                                size="icon-xs"
                                aria-label="Add automation lane"
                                aria-haspopup="menu"
                                data-testid="add-automation-button"
                            >
                                <Plus className="size-3" />
                            </Button>
                        </PopoverTrigger>
                        <PopoverContent
                            align="end"
                            sideOffset={4}
                            role="menu"
                            aria-label="Add automation lane"
                            className={cn('daw-floating-surface w-48 p-0', MENU_PANEL_CLASS_NAME)}
                        >
                            <DawMenuSectionLabel>Track</DawMenuSectionLabel>
                            {parameterButton('gain', 'Gain')}
                            {track.kind === 'vca' ? null : parameterButton('pan', 'Pan')}
                            {track.devices.length > 0 ? (
                                <>
                                    <DawMenuSeparator />
                                    {track.devices.map((device) => {
                                        const plugin = getAutomationDeviceDescriptor(
                                            device.type,
                                            device.externalInstanceId
                                        );
                                        if (!plugin) {
                                            return null;
                                        }
                                        const autoParams = plugin.parameters.filter(
                                            (param) => param.automatable || param.automationUnavailableReason
                                        );
                                        if (autoParams.length === 0) {
                                            return null;
                                        }
                                        return (
                                            <div key={device.id}>
                                                <DawMenuSectionLabel>{device.name}</DawMenuSectionLabel>
                                                {autoParams.map((param) =>
                                                    parameterButton(
                                                        createDeviceAutomationTargetId(device.id, param.id),
                                                        param.name,
                                                        `${device.name}: ${param.name}`,
                                                        param.automationUnavailableReason
                                                    )
                                                )}
                                            </div>
                                        );
                                    })}
                                </>
                            ) : null}
                        </PopoverContent>
                    </Popover>
                }
            />
            {error ? (
                <p role="alert" className="mb-2 text-xs text-destructive">
                    {error}
                </p>
            ) : null}
            {trackLanes.length > 0 ? (
                <div className="grid grid-cols-1 @md:grid-cols-2 gap-2">
                    {trackLanes.map((lane) => {
                        const reason = unavailableReason(lane.parameterId, track.devices);
                        const reasonId = reason ? `automation-unavailable-${lane.id}` : undefined;
                        return (
                            <SurfaceCard key={lane.id} className="flex items-center justify-between">
                                <div className="min-w-0 pr-2">
                                    <span
                                        className="text-[10px] text-foreground font-medium truncate"
                                        ref={lane.id === addedLaneId ? addedLaneLabelRef : undefined}
                                        title={lane.parameterName}
                                        aria-describedby={reasonId}
                                    >
                                        {lane.parameterName}
                                    </span>
                                    {reason ? (
                                        <p id={reasonId} className="text-[10px] text-muted-foreground">
                                            Unavailable: {reason}
                                        </p>
                                    ) : null}
                                </div>
                                <Row align="stretch" gap={0.5} shrink={false} className="-mr-1.5">
                                    <Button
                                        variant="ghost"
                                        size="icon-xs"
                                        className="h-6 w-6"
                                        aria-label={lane.visible ? 'Hide' : 'Show'}
                                        onClick={() => {
                                            toggleAutomationVisibility(lane.id);
                                        }}
                                    >
                                        {lane.visible ? (
                                            <Eye className="size-3" />
                                        ) : (
                                            <EyeOff className="size-3 text-muted-foreground" />
                                        )}
                                    </Button>
                                    <Button
                                        variant="ghost"
                                        size="icon-xs"
                                        className="h-6 w-6"
                                        aria-label="Remove lane"
                                        onClick={() => {
                                            removeAutomationLaneWithUndo(lane.id);
                                        }}
                                    >
                                        <Trash2 className="size-3 text-muted-foreground" />
                                    </Button>
                                </Row>
                            </SurfaceCard>
                        );
                    })}
                </div>
            ) : (
                <div>
                    <DawEmptyState
                        compact
                        title="No automation lanes yet"
                        description="Add gain, pan, or device automation from the + menu."
                    />
                </div>
            )}
            {unsupportedClipLanes.length > 0 ? (
                <div className="mt-2 space-y-1" aria-label="Unavailable clip automation">
                    {unsupportedClipLanes.map(({ lane, reason }) => (
                        <p key={lane.id} className="text-[10px] text-muted-foreground">
                            Clip automation · {lane.parameterName} is unavailable: {reason}
                        </p>
                    ))}
                </div>
            ) : null}
        </InspectorFoldRow>
    );
};

export const TrackAutomationSection = ({ track }: TrackAutomationSectionProps): ReactElement => (
    <TrackAutomation key={track.id} track={track} />
);
