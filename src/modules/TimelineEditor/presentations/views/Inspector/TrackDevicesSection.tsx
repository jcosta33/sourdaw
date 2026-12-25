import { type ReactElement, useRef, useState } from 'react';

import { Plus, Power, Trash2, Monitor, LayoutGrid, RefreshCw, FileUp } from 'lucide-react';

import { DawBlockedState } from '#/components/daw/DawBlockedState';
import { DawHeaderBand } from '#/components/daw/DawHeaderBand';
import { DawMenuDisabledRow, DawMenuSectionLabel, DawMenuSeparator } from '#/components/daw/DawMenuParts';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '#/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { logger } from '#/infra/logger/appLogger';
import { useStore } from '#/infra/store/useStore';
import {
    getPlatformPlugins,
    getPluginById,
    compileReorderDevicesAction,
    executeAddDeviceAction,
    executeRemoveDeviceAction,
    isExternalPluginDeviceType,
    projectTrackToLiveStrip,
} from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import {
    pluginScanStore,
    defaultPluginScanState,
    externalPluginActivationStore,
    defaultExternalPluginActivationState,
    pluginGuiStore,
    defaultPluginGuiState,
    externalPluginRestoreFailureStore,
    defaultExternalPluginRestoreFailureState,
} from '#/modules/PluginHost/stores';
import {
    closePluginGui,
    hasUnresolvedExternalPluginRestoreFailure,
    findScannedPluginForDevice,
    isSupportedPluginFormat,
    openPluginGui,
} from '#/modules/PluginHost/useCases';
import { showDevicePanelForType } from '#/modules/WorkspaceShell/useCases';
import { getPlatformCapabilities, DISABLED_REASONS } from '#/utils/platformCapabilities';
import { cn } from '#/utils/Styles/cn';
import { MENU_PANEL_CLASS_NAME } from '#/utils/Styles/menuShape';
import { menuBtnClass } from '#/utils/UI/contextMenuStyles';

import { type Track } from '../../../models/TrackViewTypes';
import { ChoiceCard } from '../../components/Inspector/ChoiceCard';
import { readExternalPluginStateChunk } from '../../helpers/externalPluginStateFile';

import { resolveExternalPluginEditorAccess } from './resolveExternalPluginEditorAccess';

type TrackDevicesSectionProps = {
    track: Track;
    onSelectDevice: (id: string) => void;
};

type PluginScanViewState = {
    scannedPlugins: Array<{
        id: string;
        name: string;
        format: string;
        descriptor_id?: string;
        has_custom_ui?: boolean;
        capability_metadata_reason?: string;
    }>;
};

export const TrackDevicesSection = ({ track, onSelectDevice }: TrackDevicesSectionProps): ReactElement => {
    const [showDeviceMenu, setShowDeviceMenu] = useState(false);
    const stateReplaceInputRef = useRef<HTMLInputElement>(null);
    const stateReplaceDeviceIdRef = useRef<string | null>(null);

    const pluginScanState = useStore<PluginScanViewState>(pluginScanStore, defaultPluginScanState);
    const activationState = useStore(externalPluginActivationStore, defaultExternalPluginActivationState);
    const pluginGuiState = useStore(pluginGuiStore, defaultPluginGuiState);
    // Subscribes for the render signal only: the bump fires whenever the
    // failed-restore marker set changes, and the predicate below is the
    // authority on which instances fail.
    useStore(externalPluginRestoreFailureStore, defaultExternalPluginRestoreFailureState);

    // Snapshot the platform catalog once per render instead of walking it three times
    // (effects / utility / analyzer) and re-querying capabilities twice.
    const platformPlugins = getPlatformPlugins();
    const effectPlugins = platformPlugins.filter((param) => param.category === 'effect');
    const utilityPlugins = platformPlugins.filter((param) => param.category === 'utility');
    const analyzerPlugins = platformPlugins.filter((param) => param.category === 'analyzer');
    const platformCapabilities = getPlatformCapabilities();
    const supportedExternalPlugins = pluginScanState.scannedPlugins.filter((plugin) =>
        isSupportedPluginFormat(plugin.format)
    );
    const unavailableExternalDeviceIds = new Set(
        track.devices
            .filter(
                (device) =>
                    isExternalPluginDeviceType(device.type) &&
                    (!device.externalPluginId ||
                        !findScannedPluginForDevice(device, supportedExternalPlugins) ||
                        (device.externalInstanceId
                            ? activationState.byInstanceId[device.externalInstanceId]?.status === 'error'
                            : false))
            )
            .map((device) => device.id)
    );
    // What the slot says about its activation: why a load or restore failed, or
    // why a loaded plugin is degraded. A plugin loaded before the native engine
    // started is 'active' and processes no audio, and records why on the entry.
    const externalDeviceActivationMessages = new Map<string, string>(
        track.devices.flatMap((device): Array<[string, string]> => {
            const activation = device.externalInstanceId
                ? activationState.byInstanceId[device.externalInstanceId]
                : undefined;
            if (!activation?.message) {
                return [];
            }
            return [[device.id, activation.message]];
        })
    );

    // Opacity cannot be undone by a child, so a dimmed slot that has something to say
    // dims the parts around its message and leaves the message at full strength.
    const slotDimming = (device: (typeof track.devices)[number]): { card?: string; part?: string } => {
        if (!device.bypassed && !unavailableExternalDeviceIds.has(device.id)) {
            return {};
        }
        if (externalDeviceActivationMessages.has(device.id)) {
            return { part: 'opacity-50' };
        }
        return { card: 'opacity-50' };
    };

    // Every external-plugin device that has an instance id. Having an id does not mean
    // the host holds the instance; each derivation below narrows by the status it needs.
    const externalDeviceEditors = track.devices.flatMap((device) =>
        isExternalPluginDeviceType(device.type) && device.externalInstanceId
            ? [{ device, instanceId: device.externalInstanceId }]
            : []
    );
    // The Open editor control and the inspector's editor line both read this one answer, so they cannot
    // disagree about whether the editor can be opened.
    const openableEditorDeviceIds = new Set(
        track.devices
            .filter(
                (device) =>
                    isExternalPluginDeviceType(device.type) &&
                    resolveExternalPluginEditorAccess(
                        device,
                        supportedExternalPlugins,
                        activationState.byInstanceId
                    ) === 'openable'
            )
            .map((device) => device.id)
    );
    const openEditorDeviceIds = new Set(
        externalDeviceEditors
            .filter(({ instanceId }) => pluginGuiState.byInstanceId[instanceId]?.isOpen)
            .map(({ device }) => device.id)
    );
    // The host's own refusal from the last editor attempt. Shown on the slot
    // that failed, because a control that swallowed it reads as one that does
    // nothing.
    const editorFailureMessages = new Map<string, string>(
        externalDeviceEditors.flatMap(({ device, instanceId }): Array<[string, string]> => {
            const error = pluginGuiState.byInstanceId[instanceId]?.error;
            return error ? [[device.id, error]] : [];
        })
    );
    // A failed restore leaves the slot holding the preserved project chunk but
    // the plugin on its defaults, so the user needs the explicit replacement
    // path until authoritative state exists again. Keyed on the marker, so the
    // control disappears the moment a restore or replacement succeeds.
    const restoreFailedExternalDeviceIds = new Set(
        externalDeviceEditors
            .filter(({ instanceId }) => hasUnresolvedExternalPluginRestoreFailure(instanceId))
            .map(({ device }) => device.id)
    );

    const replaceExternalDeviceState = (deviceId: string, file: File): void => {
        const chunkReady = readExternalPluginStateChunk(file)
            .then((stateChunk) =>
                executeUserAppAction({
                    type: 'setExternalPluginState',
                    payload: { intent: 'replacement', deviceId, stateChunk },
                })
            )
            .catch((error: unknown) => {
                logger.warn(`Could not read replacement state for device ${deviceId}: ${String(error)}`);
            });
        void chunkReady;
    };

    return (
        <div className="overflow-visible">
            <input
                ref={stateReplaceInputRef}
                type="file"
                className="hidden"
                aria-hidden="true"
                tabIndex={-1}
                onChange={(event) => {
                    const file = event.target.files?.[0];
                    const deviceId = stateReplaceDeviceIdRef.current;
                    stateReplaceDeviceIdRef.current = null;
                    if (file && deviceId) {
                        replaceExternalDeviceState(deviceId, file);
                    }
                    event.target.value = '';
                }}
            />
            <DawHeaderBand
                compact
                placement="inPanel"
                title="Devices"
                actions={
                    <Popover open={showDeviceMenu} onOpenChange={setShowDeviceMenu}>
                        <PopoverTrigger asChild>
                            <Button
                                variant="ghost"
                                size="icon-xs"
                                aria-label="Add device"
                                aria-haspopup="menu"
                                data-testid="add-device-button"
                            >
                                <Plus className="size-3" />
                            </Button>
                        </PopoverTrigger>
                        <PopoverContent
                            align="end"
                            sideOffset={4}
                            role="menu"
                            aria-label="Add device"
                            className={cn('daw-floating-surface w-48 p-0', MENU_PANEL_CLASS_NAME)}
                        >
                            <DawMenuSectionLabel>Effects</DawMenuSectionLabel>
                            {effectPlugins.map((plugin) => (
                                <Button
                                    variant="bare"
                                    size="bare"
                                    type="button"
                                    key={plugin.id}
                                    className={cn(menuBtnClass, 'text-foreground')}
                                    role="menuitem"
                                    onClick={() => {
                                        // Route through the action
                                        // boundary so the add lands in
                                        // one Automerge transaction and
                                        // is undoable — the same
                                        // mutation issued by an AI
                                        // prompt already goes through
                                        // this action. The dispatch door
                                        // consumes the committed-degraded
                                        // rejection so an unrealizable
                                        // runtime never surfaces as an
                                        // unhandled rejection.
                                        void executeAddDeviceAction(track.id, plugin.id);
                                        setShowDeviceMenu(false);
                                    }}
                                >
                                    {plugin.name}
                                </Button>
                            ))}
                            <DawMenuSeparator />
                            <DawMenuSectionLabel>Utility</DawMenuSectionLabel>
                            {utilityPlugins.map((plugin) => (
                                <Button
                                    variant="bare"
                                    size="bare"
                                    type="button"
                                    key={plugin.id}
                                    className={cn(menuBtnClass, 'text-foreground hover:bg-accent/50')}
                                    role="menuitem"
                                    onClick={() => {
                                        void executeAddDeviceAction(track.id, plugin.id);
                                        setShowDeviceMenu(false);
                                    }}
                                >
                                    {plugin.name}
                                </Button>
                            ))}
                            {analyzerPlugins.length > 0 ? (
                                <>
                                    <DawMenuSeparator />
                                    <DawMenuSectionLabel>Analyzer</DawMenuSectionLabel>
                                    {analyzerPlugins.map((plugin) => (
                                        <Button
                                            variant="bare"
                                            size="bare"
                                            type="button"
                                            key={plugin.id}
                                            className={cn(menuBtnClass, 'text-foreground')}
                                            role="menuitem"
                                            onClick={() => {
                                                void executeAddDeviceAction(track.id, plugin.id);
                                                setShowDeviceMenu(false);
                                            }}
                                        >
                                            {plugin.name}
                                        </Button>
                                    ))}
                                </>
                            ) : null}
                            <DawMenuSeparator />
                            <DawMenuSectionLabel>External</DawMenuSectionLabel>
                            {platformCapabilities.hasNativePlugins && supportedExternalPlugins.length > 0 ? (
                                <div className="max-h-32 overflow-y-auto">
                                    {supportedExternalPlugins.map((plugin) => (
                                        <Button
                                            variant="bare"
                                            size="bare"
                                            type="button"
                                            key={plugin.id}
                                            className={cn(menuBtnClass, 'justify-between text-foreground')}
                                            role="menuitem"
                                            onClick={() => {
                                                void executeUserAppAction({
                                                    type: 'loadExternalPlugin',
                                                    payload: { pluginId: plugin.id, trackId: track.id },
                                                });
                                                setShowDeviceMenu(false);
                                            }}
                                        >
                                            <span className="truncate">{plugin.name}</span>
                                            <span className="ml-1 shrink-0 rounded px-1 py-px text-[10px] font-bold uppercase text-muted-foreground bg-muted">
                                                {plugin.format}
                                            </span>
                                        </Button>
                                    ))}
                                </div>
                            ) : (
                                <Tooltip>
                                    <TooltipTrigger asChild>
                                        <DawMenuDisabledRow
                                            icon={
                                                <Monitor
                                                    className="size-3 shrink-0 text-label-unavailable"
                                                    aria-hidden="true"
                                                />
                                            }
                                        >
                                            {platformCapabilities.hasNativePlugins
                                                ? 'No plugins found — scan first'
                                                : 'Desktop app required'}
                                        </DawMenuDisabledRow>
                                    </TooltipTrigger>
                                    <TooltipContent side="left">
                                        {platformCapabilities.hasNativePlugins
                                            ? 'Scan for plugins in Preferences → Plugin Paths'
                                            : DISABLED_REASONS.nativePlugins}
                                    </TooltipContent>
                                </Tooltip>
                            )}
                        </PopoverContent>
                    </Popover>
                }
            />
            {track.devices.length > 0 ? (
                <div className="grid grid-cols-1 @md:grid-cols-2 gap-2">
                    {track.devices.map((device) => (
                        <ChoiceCard
                            key={device.id}
                            data-testid={`device-card-${device.id}`}
                            title={
                                editorFailureMessages.get(device.id) ?? externalDeviceActivationMessages.get(device.id)
                            }
                            className={cn(
                                'flex min-w-0 items-center justify-between cursor-grab active:cursor-grabbing',
                                slotDimming(device).card
                            )}
                            onClick={(event) => {
                                const descriptor = getPluginById(device.type);
                                if (descriptor?.hasCustomUI) {
                                    if (event.isTrusted && event.button === 0 && event.detail > 0) {
                                        showDevicePanelForType(device.type, device.id, {
                                            x: event.clientX,
                                            y: event.clientY,
                                            pointerType:
                                                event.nativeEvent instanceof PointerEvent
                                                    ? event.nativeEvent.pointerType
                                                    : undefined,
                                        });
                                    } else {
                                        showDevicePanelForType(device.type, device.id);
                                    }
                                } else {
                                    onSelectDevice(device.id);
                                }
                            }}
                            draggable
                            onDragStart={(event) => {
                                event.dataTransfer.setData('text/plain', device.id);
                                event.dataTransfer.effectAllowed = 'move';
                            }}
                            onDragOver={(event) => {
                                event.preventDefault();
                                event.dataTransfer.dropEffect = 'move';
                            }}
                            onDrop={(event) => {
                                event.preventDefault();
                                const draggedDeviceId = event.dataTransfer.getData('text/plain');
                                const action = compileReorderDevicesAction(track.id, draggedDeviceId, device.id);
                                if (action) {
                                    void executeUserAppAction(action);
                                }
                            }}
                        >
                            <Row gap={1.5} className="min-w-0 pr-2">
                                <span
                                    className={cn(
                                        'text-[10px] text-muted-foreground/50 select-none shrink-0',
                                        slotDimming(device).part
                                    )}
                                    aria-hidden="true"
                                >
                                    <Stack gap={0.5}>
                                        <div className="w-1 h-1 bg-muted rounded-full"></div>
                                        <div className="w-1 h-1 bg-muted rounded-full"></div>
                                        <div className="w-1 h-1 bg-muted rounded-full"></div>
                                    </Stack>
                                </span>
                                <div className="min-w-0">
                                    <span
                                        className={cn(
                                            'text-xs text-foreground font-medium truncate',
                                            slotDimming(device).part
                                        )}
                                    >
                                        {device.name}
                                    </span>
                                    {unavailableExternalDeviceIds.has(device.id) ? (
                                        <span
                                            className={cn(
                                                'block text-[9px] text-muted-foreground',
                                                slotDimming(device).part
                                            )}
                                        >
                                            Unavailable
                                        </span>
                                    ) : null}
                                    {externalDeviceActivationMessages.has(device.id) ? (
                                        <span
                                            id={`device-activation-message-${device.id}`}
                                            className="block break-words text-[length:var(--text-nano)] leading-tight text-[var(--color-state-warning)]"
                                            data-testid={`device-activation-message-${device.id}`}
                                        >
                                            {externalDeviceActivationMessages.get(device.id)}
                                        </span>
                                    ) : null}
                                </div>
                            </Row>
                            <Row gap={0.5} shrink={false} className={slotDimming(device).part}>
                                <Button
                                    variant="ghost"
                                    size="icon-xs"
                                    className="h-6 w-6"
                                    aria-label={
                                        unavailableExternalDeviceIds.has(device.id)
                                            ? `${device.name} unavailable`
                                            : `${device.bypassed ? 'Enable' : 'Bypass'} ${device.name}`
                                    }
                                    aria-pressed={device.bypassed}
                                    disabled={unavailableExternalDeviceIds.has(device.id)}
                                    data-testid={`device-bypass-${device.id}`}
                                    onClick={(event) => {
                                        event.stopPropagation();
                                        // Action boundary: the bypassDevice
                                        // action is undoable; the raw use case
                                        // write never entered history (#1938
                                        // precedent for the add path).
                                        void executeUserAppAction({
                                            type: 'bypassDevice',
                                            payload: { deviceId: device.id, bypassed: !device.bypassed },
                                        });
                                    }}
                                >
                                    <Power
                                        className={`size-3 ${device.bypassed || unavailableExternalDeviceIds.has(device.id) ? 'text-muted-foreground' : 'text-[var(--color-state-success)]'}`}
                                    />
                                </Button>
                                {unavailableExternalDeviceIds.has(device.id) && device.externalInstanceId ? (
                                    <Tooltip>
                                        <TooltipTrigger asChild>
                                            <Button
                                                variant="ghost"
                                                size="icon-xs"
                                                className="h-6 w-6"
                                                aria-label={`Retry ${device.name}`}
                                                aria-describedby={
                                                    externalDeviceActivationMessages.has(device.id)
                                                        ? `device-activation-message-${device.id}`
                                                        : undefined
                                                }
                                                onClick={(event) => {
                                                    event.stopPropagation();
                                                    projectTrackToLiveStrip({
                                                        trackId: track.id,
                                                        activateDormantExternalPlugins: true,
                                                    });
                                                }}
                                            >
                                                <RefreshCw className="size-3 text-muted-foreground" />
                                            </Button>
                                        </TooltipTrigger>
                                        <TooltipContent side="top">Retry plugin activation</TooltipContent>
                                    </Tooltip>
                                ) : null}
                                {openableEditorDeviceIds.has(device.id) ? (
                                    <Tooltip>
                                        <TooltipTrigger asChild>
                                            <Button
                                                variant="ghost"
                                                size="icon-xs"
                                                className="h-6 w-6"
                                                aria-label={`${openEditorDeviceIds.has(device.id) ? 'Close' : 'Open'} editor for ${device.name}`}
                                                aria-pressed={openEditorDeviceIds.has(device.id)}
                                                onClick={(event) => {
                                                    event.stopPropagation();
                                                    // One control, both directions: the
                                                    // editor is a window the user opened,
                                                    // and every DAW closes it from the
                                                    // same place it was opened.
                                                    void (openEditorDeviceIds.has(device.id)
                                                        ? closePluginGui(device.externalInstanceId!)
                                                        : openPluginGui(device.externalInstanceId!));
                                                }}
                                            >
                                                <LayoutGrid className="size-3 text-text-secondary" />
                                            </Button>
                                        </TooltipTrigger>
                                        <TooltipContent side="top">
                                            {editorFailureMessages.get(device.id) ??
                                                (openEditorDeviceIds.has(device.id)
                                                    ? 'Close plugin editor'
                                                    : 'Open plugin editor')}
                                        </TooltipContent>
                                    </Tooltip>
                                ) : null}
                                {isExternalPluginDeviceType(device.type) &&
                                device.externalInstanceId &&
                                restoreFailedExternalDeviceIds.has(device.id) ? (
                                    <Tooltip>
                                        <TooltipTrigger asChild>
                                            <Button
                                                variant="ghost"
                                                size="icon-xs"
                                                className="h-6 w-6"
                                                aria-label={`Replace saved state for ${device.name}`}
                                                data-testid={`device-replace-state-${device.id}`}
                                                onClick={(event) => {
                                                    event.stopPropagation();
                                                    stateReplaceDeviceIdRef.current = device.id;
                                                    stateReplaceInputRef.current?.click();
                                                }}
                                            >
                                                <FileUp className="size-3 text-text-secondary" />
                                            </Button>
                                        </TooltipTrigger>
                                        <TooltipContent side="top">
                                            Plugin rejected its saved state on load — load a state file from the plugin
                                            to replace it
                                        </TooltipContent>
                                    </Tooltip>
                                ) : null}
                                <Button
                                    variant="ghost"
                                    size="icon-xs"
                                    className="h-6 w-6"
                                    aria-label={`Remove ${device.name}`}
                                    data-testid={`device-remove-${device.id}`}
                                    onClick={(event) => {
                                        event.stopPropagation();
                                        void executeRemoveDeviceAction(device.id);
                                    }}
                                >
                                    <Trash2 className="size-3 text-muted-foreground" />
                                </Button>
                            </Row>
                        </ChoiceCard>
                    ))}
                </div>
            ) : (
                <div className="mx-1">
                    <DawBlockedState
                        compact
                        eyebrow="Device Rack"
                        title="Nothing in the oven yet"
                        description="Hit + to add an instrument, effect, utility, or analyzer."
                        summary="The rack can host built-in effects, analyzers, and desktop plugins when available."
                    />
                </div>
            )}
        </div>
    );
};
