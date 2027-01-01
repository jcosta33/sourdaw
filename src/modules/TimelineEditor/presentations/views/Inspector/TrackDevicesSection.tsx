import { type ChangeEvent, type ReactElement, useLayoutEffect, useRef } from 'react';

import { DawEyebrowLabel } from '#/components/daw/DawEyebrowLabel';
import { RECESSED_SURFACE_CLASS_NAME } from '#/components/daw/recessedSurface';
import { logger } from '#/infra/logger/appLogger';
import { useStore } from '#/infra/store/useStore';
import { executeRemoveDeviceAction } from '#/modules/Arrangement/useCases';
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
import { isSupportedPluginFormat } from '#/modules/PluginHost/useCases';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';
import { getDevicePanelFocusFallback } from '#/utils/UI/getDevicePanelFocusFallback';

import { type Track } from '../../../models/TrackViewTypes';
import { readExternalPluginStateChunk } from '../../helpers/externalPluginStateFile';

import { AddDeviceMenu } from './AddDeviceMenu';
import { deriveDeviceSlot, type DeviceHostState } from './deriveDeviceSlot';
import { DeviceCard } from './DeviceCard';

type TrackDevicesSectionProps = {
    track: Track;
    onSelectDevice: (id: string, byKeyboard: boolean) => void;
};

function replaceExternalDeviceState(deviceId: string, file: File): void {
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
}

/** One hidden file picker for the whole rack, remembering which device asked. */
function useDeviceStateReplacement() {
    const inputRef = useRef<HTMLInputElement>(null);
    const deviceIdRef = useRef<string | null>(null);

    const requestReplacement = (deviceId: string): void => {
        deviceIdRef.current = deviceId;
        inputRef.current?.click();
    };
    const onFileChosen = (event: ChangeEvent<HTMLInputElement>): void => {
        const file = event.target.files?.[0];
        const deviceId = deviceIdRef.current;
        deviceIdRef.current = null;
        if (file && deviceId) {
            replaceExternalDeviceState(deviceId, file);
        }
        event.target.value = '';
    };

    return { inputRef, requestReplacement, onFileChosen };
}

function useDeviceHostState(): DeviceHostState {
    const scanState = useStore(pluginScanStore, defaultPluginScanState);
    const activationState = useStore(externalPluginActivationStore, defaultExternalPluginActivationState);
    const guiState = useStore(pluginGuiStore, defaultPluginGuiState);
    const restoreFailures = useStore(externalPluginRestoreFailureStore, defaultExternalPluginRestoreFailureState);

    return {
        supportedPlugins: scanState.scannedPlugins.filter((plugin) => isSupportedPluginFormat(plugin.format)),
        activations: activationState.byInstanceId,
        editors: guiState.byInstanceId,
        restoreFailureVersion: restoreFailures.version,
    };
}

type PendingRemoval = {
    trackId: string;
    deviceId: string;
    index: number;
};

/**
 * Removes a device. After a removal made by keyboard, focus that fell with the card goes to the card
 * that took its place, else the one before it, else the add key.
 */
function useDeviceRemoval(track: Track) {
    const rackRef = useRef<HTMLDivElement>(null);
    const removalRef = useRef<PendingRemoval | null>(null);

    useLayoutEffect(() => {
        const removal = removalRef.current;
        const stillListed = track.devices.some((device) => device.id === removal?.deviceId);
        if (!removal || stillListed) {
            return;
        }
        removalRef.current = null;

        const rack = rackRef.current;
        // A panel showing the removed device closes with it, and sends the focus that fell on to its fallback.
        const focused = document.activeElement;
        const hasFallen = focused === document.body || focused === getDevicePanelFocusFallback();
        if (!rack || removal.trackId !== track.id || !hasFallen) {
            return;
        }
        const heads = rack.querySelectorAll<HTMLElement>('[data-device-head]');
        const neighbour = heads[removal.index] ?? heads[removal.index - 1];
        (neighbour ?? rack.querySelector<HTMLElement>('[data-device-add]'))?.focus();
    }, [track.id, track.devices]);

    const dispatchRemoval = async (deviceId: string, removal: PendingRemoval | null): Promise<void> => {
        const { status } = await executeRemoveDeviceAction(deviceId);
        // A refused removal leaves no focus to hand on, even if the device goes later by another hand.
        if (status === 'not-applied' && removalRef.current === removal) {
            removalRef.current = null;
        }
    };

    const removeDevice = (deviceId: string, handsFocusOn: boolean): void => {
        const index = track.devices.findIndex((device) => device.id === deviceId);
        const removal = handsFocusOn ? { trackId: track.id, deviceId, index } : null;
        removalRef.current = removal;
        void dispatchRemoval(deviceId, removal);
    };

    return { rackRef, removeDevice };
}

const EmptyDeviceRack = (): ReactElement => (
    <div
        className={cn(
            'flex flex-col gap-1 px-2.5 py-3 text-center',
            RECESSED_SURFACE_CLASS_NAME,
            FORCED_EDGE_CLASS_NAME
        )}
    >
        <DawEyebrowLabel>Device Rack</DawEyebrowLabel>
        <p className="text-xs leading-4 text-text-primary">Nothing in the oven yet</p>
        <p className="text-[11px] leading-[14px] text-text-secondary">
            Hit + to add an instrument, effect, utility, or analyzer.
        </p>
        <p className="text-[11px] leading-[14px] text-text-tertiary">
            The rack can host built-in effects, analyzers, and desktop plugins when available.
        </p>
    </div>
);

export const TrackDevicesSection = ({ track, onSelectDevice }: TrackDevicesSectionProps): ReactElement => {
    const hostState = useDeviceHostState();
    const { inputRef, requestReplacement, onFileChosen } = useDeviceStateReplacement();
    const { rackRef, removeDevice } = useDeviceRemoval(track);

    return (
        <div ref={rackRef} className="flex flex-col gap-2">
            <input
                ref={inputRef}
                type="file"
                className="hidden"
                aria-hidden="true"
                tabIndex={-1}
                onChange={onFileChosen}
            />
            <div className="flex items-center justify-between gap-2">
                <h2 className="min-w-0 truncate text-xs leading-4 text-text-secondary">Devices</h2>
                <div className="-my-[5px]">
                    <AddDeviceMenu trackId={track.id} />
                </div>
            </div>
            {track.devices.length === 0 ? <EmptyDeviceRack /> : null}
            {track.devices.map((device) => (
                <DeviceCard
                    key={device.id}
                    trackId={track.id}
                    device={device}
                    slot={deriveDeviceSlot(device, hostState)}
                    onSelectDevice={onSelectDevice}
                    onReplaceState={requestReplacement}
                    onRemove={removeDevice}
                />
            ))}
        </div>
    );
};
