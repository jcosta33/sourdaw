import { type ReactElement, useLayoutEffect, useRef } from 'react';

import { DawEyebrowLabel } from '#/components/daw/DawEyebrowLabel';
import { RECESSED_SURFACE_CLASS_NAME } from '#/components/daw/recessedSurface';
import { executeRemoveDeviceAction } from '#/modules/Arrangement/useCases';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';
import { getDevicePanelFocusFallback } from '#/utils/UI/getDevicePanelFocusFallback';
import { labelChainItems } from '#/utils/UI/labelChainItems';

import { type Track } from '../../../models/TrackViewTypes';

import { AddDeviceMenu } from './AddDeviceMenu';
import { deriveDeviceSlot } from './deriveDeviceSlot';
import { DeviceCard } from './DeviceCard';
import { useDeviceHostState } from './useDeviceHostState';
import { useDeviceStateReplacement } from './useDeviceStateReplacement';

type TrackDevicesSectionProps = {
    track: Track;
    onSelectDevice: (id: string, byKeyboard: boolean) => void;
};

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
            {labelChainItems(track.devices, 'insert').map(({ item: device, accessibleName }) => (
                <DeviceCard
                    key={device.id}
                    trackId={track.id}
                    device={device}
                    accessibleName={accessibleName}
                    slot={deriveDeviceSlot(device, hostState)}
                    onSelectDevice={onSelectDevice}
                    onReplaceState={requestReplacement}
                    onRemove={removeDevice}
                />
            ))}
        </div>
    );
};
