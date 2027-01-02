import { type DragEvent, type KeyboardEvent, type MouseEvent, type ReactElement, useState } from 'react';

import {
    BarChart3,
    FileUp,
    LayoutGrid,
    type LucideIcon,
    Piano,
    Plug,
    RefreshCw,
    Settings2,
    Sliders,
    Trash2,
} from 'lucide-react';

import { RECESSED_SURFACE_CLASS_NAME } from '#/components/daw/recessedSurface';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { compileReorderDevicesAction, getPluginById, projectTrackToLiveStrip } from '#/modules/Arrangement/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { enableSafeStartExternalPlugin } from '#/modules/PluginHost/useCases';
import { showDevicePanelForType } from '#/modules/WorkspaceShell/useCases';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type Device } from '../../../models/TrackViewTypes';

import { claimRemoveKey } from './claimRemoveKey';
import { type DeviceSlot } from './deriveDeviceSlot';
import { DeviceCardMenu } from './DeviceCardMenu';
import { toggleDeviceEditor } from './toggleDeviceEditor';

type DeviceCategory = NonNullable<ReturnType<typeof getPluginById>>['category'];

const CATEGORY_ICONS: Record<DeviceCategory, LucideIcon> = {
    instrument: Piano,
    effect: Sliders,
    analyzer: BarChart3,
    utility: Settings2,
};

/** The head's keys show under the pointer and to keyboard focus, and always beside the head where a finger may tap. */
const REVEALED_CLASS_NAME =
    'opacity-0 group-hover/device:opacity-100 group-has-[:focus-visible]/device:opacity-100 [@media(hover:none)]:static [@media(hover:none)]:opacity-100 [@media(any-pointer:coarse)]:static [@media(any-pointer:coarse)]:opacity-100';
/**
 * The kind makes room for those keys, unless they already have their own. The group selectors outrank a
 * bare media query, so the two that bring the kind back are important.
 */
const CONCEALED_CLASS_NAME =
    'group-hover/device:opacity-0 group-has-[:focus-visible]/device:opacity-0 [@media(hover:none)]:min-w-0 [@media(hover:none)]:opacity-100! [@media(any-pointer:coarse)]:min-w-0 [@media(any-pointer:coarse)]:opacity-100!';

function describeDeviceKind(device: Device, pluginFormat: string | undefined) {
    const descriptor = getPluginById(device.type);
    if (!descriptor) {
        return { Icon: Plug, label: pluginFormat?.toUpperCase() ?? '' };
    }
    const { category, name } = descriptor;
    const Icon = CATEGORY_ICONS[category];
    // A device still carrying its type's name would otherwise say it twice.
    if (device.name === name) {
        return { Icon, label: `${category.charAt(0).toUpperCase()}${category.slice(1)}` };
    }
    return { Icon, label: name };
}

/**
 * A pointer must not leave focus on a key, where Space presses it instead of reaching transport. Nor on
 * nothing: a panel being replaced takes that as leave to focus its own opener again. The card holds it.
 */
function holdFocusOnCard(card: HTMLElement | null): void {
    card?.focus({ preventScroll: true });
}

type SelectDevice = (deviceId: string, byKeyboard: boolean) => void;

function openDevice(event: MouseEvent<HTMLButtonElement>, device: Device, onSelectDevice: SelectDevice): void {
    // Before the panel opens: it hands focus back to whatever holds it now.
    if (event.detail > 0) {
        holdFocusOnCard(event.currentTarget.closest<HTMLElement>('[data-device-card]'));
    }
    if (!getPluginById(device.type)?.hasCustomUI) {
        onSelectDevice(device.id, event.detail === 0);
        return;
    }
    if (event.isTrusted && event.button === 0 && event.detail > 0) {
        showDevicePanelForType(device.type, device.id, {
            x: event.clientX,
            y: event.clientY,
            pointerType: event.nativeEvent instanceof PointerEvent ? event.nativeEvent.pointerType : undefined,
        });
        return;
    }
    showDevicePanelForType(device.type, device.id);
}

function reorderDevice(event: DragEvent, trackId: string, targetDeviceId: string): void {
    event.preventDefault();
    const draggedDeviceId = event.dataTransfer.getData('text/plain');
    const action = compileReorderDevicesAction(trackId, draggedDeviceId, targetDeviceId);
    if (action) {
        void executeUserAppAction(action);
    }
}

function resolvePowerLabel({
    unavailable,
    safeStartDisabled,
    bypassed,
    accessibleName,
}: {
    unavailable: boolean;
    safeStartDisabled: boolean;
    bypassed: boolean;
    accessibleName: string;
}): string {
    if (safeStartDisabled) {
        return `${accessibleName} switched off for safe start`;
    }
    if (unavailable) {
        return `${accessibleName} unavailable`;
    }
    return `${bypassed ? 'Enable' : 'Bypass'} ${accessibleName}`;
}

const DevicePowerKey = ({
    device,
    accessibleName,
    unavailable,
    safeStartDisabled,
}: {
    device: Device;
    accessibleName: string;
    unavailable: boolean;
    safeStartDisabled: boolean;
}): ReactElement => {
    const off = unavailable || safeStartDisabled;
    const lit = !device.bypassed && !off;
    const powerLabel = resolvePowerLabel({
        unavailable,
        safeStartDisabled,
        bypassed: device.bypassed,
        accessibleName,
    });

    return (
        <Button
            variant="bare"
            size="bare"
            // The drawn key is 20px wide; the pseudo element keeps 24px to hit.
            className="relative h-[26px] w-5 rounded-micro disabled:opacity-100 after:absolute after:-inset-x-0.5 after:inset-y-0 after:content-['']"
            aria-label={powerLabel}
            aria-pressed={device.bypassed}
            disabled={off}
            data-testid={`device-bypass-${device.id}`}
            onClick={() => {
                void executeUserAppAction({
                    type: 'bypassDevice',
                    payload: { deviceId: device.id, bypassed: !device.bypassed },
                });
            }}
        >
            <span
                aria-hidden="true"
                className={cn(
                    'size-[5px] rounded-full',
                    // Unlit, the dot is too faint on the recess floor to be seen without its edge.
                    lit
                        ? 'daw-led [--lamp:var(--color-lamp-play)]'
                        : 'border border-choice-edge bg-(--color-lamp-off) forced-colors:border-[CanvasText]'
                )}
            />
        </Button>
    );
};

type DeviceOpenKeyProps = {
    device: Device;
    accessibleName: string;
    slot: DeviceSlot;
    onSelectDevice: SelectDevice;
};

const DeviceOpenKey = ({ device, accessibleName, slot, onSelectDevice }: DeviceOpenKeyProps): ReactElement => {
    const { Icon, label } = describeDeviceKind(device, slot.pluginFormat);
    const quiet = device.bypassed || slot.unavailable || slot.safeStartDisabled;
    const editorOpen = slot.editor?.isOpen === true;
    const kindId = `device-kind-${device.id}`;

    return (
        <Button
            variant="bare"
            size="bare"
            className="h-full min-w-0 flex-1 cursor-grab justify-start gap-2 rounded-sm text-left active:cursor-grabbing"
            aria-label={`Open ${accessibleName}`}
            aria-describedby={kindId}
            data-device-head={device.id}
            onClick={(event) => openDevice(event, device, onSelectDevice)}
        >
            <span
                aria-hidden="true"
                className={cn(
                    'grid w-6 shrink-0 place-items-center',
                    quiet ? 'text-choice-idle' : 'text-(--color-device-glyph)'
                )}
            >
                <Icon className="size-3.5" />
            </span>
            <span
                className={cn(
                    'min-w-0 flex-auto truncate text-[13px] leading-[17px]',
                    quiet ? 'text-choice-idle' : 'text-text-primary'
                )}
            >
                {device.name}
            </span>
            <span
                id={kindId}
                className={cn(
                    // The kind gives way long before the name does.
                    'shrink-[999] truncate text-right text-[11px] leading-[14px]',
                    slot.editor ? 'min-w-[52px]' : 'min-w-[26px]',
                    quiet ? 'text-choice-idle' : 'text-text-secondary',
                    // An open editor's key stands beside the head, so the kind has nothing to make room for.
                    editorOpen ? 'min-w-0' : CONCEALED_CLASS_NAME
                )}
            >
                {label}
            </span>
        </Button>
    );
};

type DeviceHeadKeysProps = {
    device: Device;
    accessibleName: string;
    slot: DeviceSlot;
    onRemove: (handsFocusOn: boolean) => void;
};

const DeviceHeadKeys = ({ device, accessibleName, slot, onRemove }: DeviceHeadKeysProps): ReactElement => {
    const { editor } = slot;
    // An open editor's key stays in view, so the keys stand beside the head where nothing lies under them.
    const beside = editor?.isOpen === true;

    return (
        <div className={cn('flex items-center', !beside && ['absolute inset-y-0 right-0', REVEALED_CLASS_NAME])}>
            {editor ? (
                <Tooltip>
                    <TooltipTrigger asChild>
                        <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`${editor.isOpen ? 'Close' : 'Open'} editor for ${accessibleName}`}
                            aria-pressed={editor.isOpen}
                            onClick={() => toggleDeviceEditor(editor)}
                        >
                            <LayoutGrid className="size-3.5" />
                        </Button>
                    </TooltipTrigger>
                    <TooltipContent side="top">
                        {slot.editorFailure ?? (editor.isOpen ? 'Close plugin editor' : 'Open plugin editor')}
                    </TooltipContent>
                </Tooltip>
            ) : null}
            <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Remove ${accessibleName}`}
                data-testid={`device-remove-${device.id}`}
                className={cn(beside && REVEALED_CLASS_NAME)}
                // Only a key press hands focus on: after a click, Space belongs to transport.
                onClick={(event) => onRemove(event.detail === 0)}
            >
                <Trash2 className="size-3.5" />
            </Button>
        </div>
    );
};

type DeviceCardStatusProps = {
    trackId: string;
    device: Device;
    accessibleName: string;
    slot: DeviceSlot;
    onReplaceState: (deviceId: string) => void;
};

const DeviceCardStatusLabel = ({
    safeStartDisabled,
    unavailable,
}: {
    safeStartDisabled: boolean;
    unavailable: boolean;
}): ReactElement | null => {
    if (safeStartDisabled) {
        return <span className="block text-[11px] leading-[14px] text-text-secondary">Off (safe start)</span>;
    }
    if (unavailable) {
        return <span className="block text-[11px] leading-[14px] text-text-secondary">Unavailable</span>;
    }
    return null;
};

const SafeStartTurnOnButton = ({
    trackId,
    instanceId,
    accessibleName,
    describedById,
}: {
    trackId: string;
    instanceId: string;
    accessibleName: string;
    describedById: string | undefined;
}): ReactElement => (
    <Button
        variant="default"
        size="sm"
        type="button"
        aria-label={`Turn on ${accessibleName}`}
        aria-describedby={describedById}
        onClick={() => {
            enableSafeStartExternalPlugin(instanceId);
            projectTrackToLiveStrip({ trackId, activateDormantExternalPlugins: true });
        }}
    >
        Turn on
    </Button>
);

const DeviceCardStatusActions = ({
    trackId,
    device,
    accessibleName,
    slot,
    describedById,
    onReplaceState,
}: {
    trackId: string;
    device: Device;
    accessibleName: string;
    slot: DeviceSlot;
    describedById: string | undefined;
    onReplaceState: (deviceId: string) => void;
}): ReactElement => {
    const instanceId = device.externalInstanceId;
    return (
        <>
            {slot.safeStartDisabled && instanceId ? (
                <SafeStartTurnOnButton
                    trackId={trackId}
                    instanceId={instanceId}
                    accessibleName={accessibleName}
                    describedById={describedById}
                />
            ) : null}
            {slot.unavailable && instanceId ? (
                <Tooltip>
                    <TooltipTrigger asChild>
                        <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`Retry ${accessibleName}`}
                            aria-describedby={describedById}
                            onClick={() => {
                                projectTrackToLiveStrip({ trackId, activateDormantExternalPlugins: true });
                            }}
                        >
                            <RefreshCw className="size-3.5" />
                        </Button>
                    </TooltipTrigger>
                    <TooltipContent side="top">Retry plugin activation</TooltipContent>
                </Tooltip>
            ) : null}
            {slot.canReplaceState ? (
                <Tooltip>
                    <TooltipTrigger asChild>
                        <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`Replace saved state for ${accessibleName}`}
                            data-testid={`device-replace-state-${device.id}`}
                            onClick={() => onReplaceState(device.id)}
                        >
                            <FileUp className="size-3.5" />
                        </Button>
                    </TooltipTrigger>
                    <TooltipContent side="top">
                        Plugin rejected its saved state on load — load a state file from the plugin to replace it
                    </TooltipContent>
                </Tooltip>
            ) : null}
        </>
    );
};

/** What the slot has to say, and the ways out of it. It never hides behind the pointer. */
const DeviceCardStatus = ({
    trackId,
    device,
    accessibleName,
    slot,
    onReplaceState,
}: DeviceCardStatusProps): ReactElement | null => {
    const { unavailable, safeStartDisabled, activationMessage, canReplaceState } = slot;
    if (!unavailable && !safeStartDisabled && !activationMessage && !canReplaceState) {
        return null;
    }
    const messageId = `device-activation-message-${device.id}`;
    const describedById = activationMessage ? messageId : undefined;
    const messageClassName = safeStartDisabled ? 'text-text-secondary' : 'text-[var(--color-state-warning)]';

    return (
        <div className="flex items-start gap-2 pr-2.5 pb-2 pl-[34px]">
            <div className="min-w-0 flex-1">
                <DeviceCardStatusLabel safeStartDisabled={safeStartDisabled} unavailable={unavailable} />
                {activationMessage ? (
                    <span
                        id={messageId}
                        className={cn(
                            'block break-words text-[length:var(--text-nano)] leading-tight',
                            messageClassName
                        )}
                        data-testid={messageId}
                    >
                        {activationMessage}
                    </span>
                ) : null}
            </div>
            <DeviceCardStatusActions
                trackId={trackId}
                device={device}
                accessibleName={accessibleName}
                slot={slot}
                describedById={describedById}
                onReplaceState={onReplaceState}
            />
        </div>
    );
};

type DeviceCardProps = {
    trackId: string;
    device: Device;
    accessibleName: string;
    slot: DeviceSlot;
    onSelectDevice: SelectDevice;
    onReplaceState: (deviceId: string) => void;
    onRemove: (deviceId: string, handsFocusOn: boolean) => void;
};

/** Where the card's menu is open, and the two ways to ask for it. */
function useCardMenu() {
    const [menuAnchor, setMenuAnchor] = useState<{ x: number; y: number } | null>(null);

    const openMenuAtPointer = (event: MouseEvent<HTMLDivElement>): void => {
        event.preventDefault();
        event.stopPropagation();
        // The menu returns focus to what held it on opening.
        holdFocusOnCard(event.currentTarget);
        setMenuAnchor({ x: event.clientX, y: event.clientY });
    };
    const openMenuFromKey = (event: KeyboardEvent): void => {
        const asksForMenu = event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey);
        if (!asksForMenu) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        const bounds = event.currentTarget.getBoundingClientRect();
        setMenuAnchor({ x: bounds.left, y: bounds.bottom });
    };
    const closeMenu = (): void => setMenuAnchor(null);

    return { menuAnchor, openMenuAtPointer, openMenuFromKey, closeMenu };
}

export const DeviceCard = ({
    trackId,
    device,
    accessibleName,
    slot,
    onSelectDevice,
    onReplaceState,
    onRemove,
}: DeviceCardProps): ReactElement => {
    const { menuAnchor, openMenuAtPointer, openMenuFromKey, closeMenu } = useCardMenu();
    const remove = (handsFocusOn: boolean): void => onRemove(device.id, handsFocusOn);

    return (
        <>
            <div
                role="group"
                aria-label={`${accessibleName} device`}
                data-testid={`device-card-${device.id}`}
                data-device-card=""
                title={slot.editorFailure ?? slot.activationMessage}
                // Focusable only from script: it is where a pointer leaves focus, so it draws no ring.
                tabIndex={-1}
                className={cn('group/device min-w-0 outline-none', RECESSED_SURFACE_CLASS_NAME, FORCED_EDGE_CLASS_NAME)}
                draggable
                onDragStart={(event) => {
                    // A drag ends in no click, and a moved card gets its focus back from script.
                    holdFocusOnCard(event.currentTarget);
                    event.dataTransfer.setData('text/plain', device.id);
                    event.dataTransfer.effectAllowed = 'move';
                }}
                onDragOver={(event) => {
                    event.preventDefault();
                    event.dataTransfer.dropEffect = 'move';
                }}
                onDrop={(event) => reorderDevice(event, trackId, device.id)}
                onContextMenu={openMenuAtPointer}
                onKeyDown={(event) => {
                    claimRemoveKey(event, () => remove(true));
                    openMenuFromKey(event);
                }}
            >
                <div className="flex h-[38px] items-center gap-2 pr-2.5 pl-1.5">
                    <DevicePowerKey
                        device={device}
                        accessibleName={accessibleName}
                        unavailable={slot.unavailable}
                        safeStartDisabled={slot.safeStartDisabled}
                    />
                    <div className="relative flex h-full min-w-0 flex-1 items-center">
                        <DeviceOpenKey
                            device={device}
                            accessibleName={accessibleName}
                            slot={slot}
                            onSelectDevice={onSelectDevice}
                        />
                        <DeviceHeadKeys device={device} accessibleName={accessibleName} slot={slot} onRemove={remove} />
                    </div>
                </div>
                <DeviceCardStatus
                    trackId={trackId}
                    device={device}
                    accessibleName={accessibleName}
                    slot={slot}
                    onReplaceState={onReplaceState}
                />
            </div>
            {menuAnchor ? (
                <DeviceCardMenu
                    deviceName={accessibleName}
                    anchor={menuAnchor}
                    editor={slot.editor}
                    onToggleEditor={() => {
                        if (slot.editor) {
                            toggleDeviceEditor(slot.editor);
                        }
                    }}
                    onRemove={remove}
                    onClose={closeMenu}
                />
            ) : null}
        </>
    );
};
