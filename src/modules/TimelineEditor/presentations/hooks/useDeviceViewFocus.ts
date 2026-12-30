import { useEffect, useLayoutEffect, useRef } from 'react';

type Shown = {
    clipId: string | null;
    device: { id: string } | null;
};

type DeviceOrigin = {
    deviceId: string;
    clipId: string | null;
};

/** Focuses `target` only where focus fell with the view it was in, never from something the user holds. */
function focusIfFallen(target: HTMLElement | null | undefined): void {
    if (document.activeElement === document.body) {
        target?.focus();
    }
}

function findDeviceRow(deviceId: string): HTMLElement | undefined {
    const rows = document.querySelectorAll<HTMLElement>('[data-device-head]');
    return Array.from(rows).find((row) => row.dataset.deviceHead === deviceId);
}

/**
 * Takes keyboard focus into the device view and back to the row it was opened from. The row is remembered
 * for one visit, and given up on any use of the pointer or when another track or clip is selected.
 * Returns how a row opens its device.
 */
export function useDeviceViewFocus({ clipId, device }: Shown, selectDevice: (deviceId: string) => void) {
    const originRef = useRef<DeviceOrigin | null>(null);
    const shownDeviceId = device?.id;

    useEffect(() => {
        const forget = (): void => {
            originRef.current = null;
        };
        document.addEventListener('pointerdown', forget, true);
        return () => document.removeEventListener('pointerdown', forget, true);
    }, []);

    useLayoutEffect(() => {
        const origin = originRef.current;
        if (!origin) {
            return;
        }
        if (origin.clipId === clipId && origin.deviceId === shownDeviceId) {
            focusIfFallen(document.querySelector<HTMLElement>('[data-device-view-header] button'));
            return;
        }
        originRef.current = null;
        // Another device's view, or a track without this one, holds no such row.
        if (origin.clipId === clipId && shownDeviceId === undefined) {
            focusIfFallen(findDeviceRow(origin.deviceId));
        }
    }, [clipId, shownDeviceId]);

    return (deviceId: string, byKeyboard: boolean): void => {
        originRef.current = byKeyboard ? { deviceId, clipId } : null;
        selectDevice(deviceId);
    };
}
