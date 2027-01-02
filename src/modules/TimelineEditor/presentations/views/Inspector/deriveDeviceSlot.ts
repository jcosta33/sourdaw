import { isExternalPluginDeviceType } from '#/modules/Arrangement/useCases';
import { type ExternalPluginActivationStatus, type PluginGuiStatus } from '#/modules/PluginHost/stores';
import { findScannedPluginForDevice, hasUnresolvedExternalPluginRestoreFailure } from '#/modules/PluginHost/useCases';
import { parsePortablePluginId } from '#/utils/parsePortablePluginId';

import { type Device } from '../../../models/TrackViewTypes';

import { resolveExternalPluginEditorAccess, type SupportedScannedPlugin } from './resolveExternalPluginEditorAccess';

export type DeviceHostState = {
    supportedPlugins: readonly SupportedScannedPlugin[];
    activations: Readonly<Record<string, ExternalPluginActivationStatus>>;
    editors: Readonly<Record<string, PluginGuiStatus>>;
    /** The failed-restore marker is read outside any store; a new version is what gets the slots read again. */
    restoreFailureVersion: number;
};

export type DeviceEditor = {
    instanceId: string;
    isOpen: boolean;
};

export type DeviceSlot = {
    unavailable: boolean;
    /** Switched off for safe start; settings and automation are preserved until turned on. */
    safeStartDisabled: boolean;
    /** Why a load or restore failed, or why a loaded plugin is degraded. */
    activationMessage: string | undefined;
    /** The host's own refusal from the last attempt to open the editor. */
    editorFailure: string | undefined;
    /** Present only while the editor can be opened. */
    editor: DeviceEditor | null;
    /** A failed restore stands: the project keeps the saved state and the plugin runs on its defaults. */
    canReplaceState: boolean;
    /** An external plugin's format, from the scan or else from the name the project stores it by. */
    pluginFormat: string | undefined;
};

type HostedSlot = Pick<DeviceSlot, 'editor' | 'editorFailure' | 'canReplaceState'>;

function readActivation(device: Device, host: DeviceHostState): ExternalPluginActivationStatus | undefined {
    if (!device.externalInstanceId) {
        return undefined;
    }
    return host.activations[device.externalInstanceId];
}

function isSafeStartDisabled(device: Device, host: DeviceHostState): boolean {
    return isExternalPluginDeviceType(device.type) && readActivation(device, host)?.status === 'disabled';
}

function isUnavailable(device: Device, host: DeviceHostState): boolean {
    if (!isExternalPluginDeviceType(device.type)) {
        return false;
    }
    if (readActivation(device, host)?.status === 'disabled') {
        return false;
    }
    if (!device.externalPluginId || !findScannedPluginForDevice(device, host.supportedPlugins)) {
        return true;
    }
    return readActivation(device, host)?.status === 'error';
}

function readPluginFormat(device: Device, host: DeviceHostState): string | undefined {
    if (!isExternalPluginDeviceType(device.type)) {
        return undefined;
    }
    const scannedFormat = findScannedPluginForDevice(device, host.supportedPlugins)?.format;
    return scannedFormat ?? parsePortablePluginId(device.externalPluginPortableId)?.format;
}

function readHostedSlot(device: Device, host: DeviceHostState): HostedSlot {
    const instanceId = device.externalInstanceId;
    if (!isExternalPluginDeviceType(device.type) || !instanceId) {
        return { editor: null, editorFailure: undefined, canReplaceState: false };
    }

    const gui = host.editors[instanceId];
    const access = resolveExternalPluginEditorAccess(device, host.supportedPlugins, host.activations);
    const isOpen = gui?.isOpen === true;

    return {
        editor: access === 'openable' ? { instanceId, isOpen } : null,
        editorFailure: gui?.error,
        canReplaceState: hasUnresolvedExternalPluginRestoreFailure(instanceId),
    };
}

export function deriveDeviceSlot(device: Device, host: DeviceHostState): DeviceSlot {
    return {
        unavailable: isUnavailable(device, host),
        safeStartDisabled: isSafeStartDisabled(device, host),
        activationMessage: readActivation(device, host)?.message,
        pluginFormat: readPluginFormat(device, host),
        ...readHostedSlot(device, host),
    };
}
