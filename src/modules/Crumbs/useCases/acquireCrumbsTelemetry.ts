import { crumbsStore, setMetering } from '../stores/crumbsStore';

const owners = new Map<string, object>();
const reservations = new Map<string, object>();

export function acquireCrumbsTelemetry(deviceId: string) {
    const owner = {};
    reservations.set(deviceId, owner);

    function clear(): void {
        if (owners.get(deviceId) !== owner) {
            return;
        }
        const state = crumbsStore.value?.[deviceId];
        if (state && state.activeVoices !== 0) {
            setMetering(deviceId, state.peakLeft, state.peakRight, 0);
        }
    }

    return {
        isPending: () => reservations.get(deviceId) === owner,
        promote(): boolean {
            if (reservations.get(deviceId) !== owner) {
                return false;
            }
            reservations.delete(deviceId);
            owners.set(deviceId, owner);
            clear();
            return true;
        },
        isCurrent: () => owners.get(deviceId) === owner,
        publish(reading: { activeVoices: number }): void {
            if (owners.get(deviceId) !== owner) {
                return;
            }
            const state = crumbsStore.value?.[deviceId];
            if (!state || state.activeVoices === reading.activeVoices) {
                return;
            }
            setMetering(deviceId, state.peakLeft, state.peakRight, reading.activeVoices);
        },
        clear,
        release(): void {
            if (reservations.get(deviceId) === owner) {
                reservations.delete(deviceId);
            }
            if (owners.get(deviceId) !== owner) {
                return;
            }
            clear();
            owners.delete(deviceId);
        },
    };
}

export function retireCrumbsTelemetry(): void {
    reservations.clear();
    owners.clear();
}
