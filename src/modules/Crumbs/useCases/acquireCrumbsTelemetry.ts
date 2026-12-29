import { crumbsStore, setMetering } from '../stores/crumbsStore';

const owners = new Map<string, object>();

export function acquireCrumbsTelemetry(deviceId: string) {
    const owner = {};
    owners.set(deviceId, owner);

    function clear(): void {
        if (owners.get(deviceId) !== owner) {
            return;
        }
        const state = crumbsStore.value?.[deviceId];
        if (state && (state.peakLeft !== 0 || state.peakRight !== 0 || state.activeVoices !== 0)) {
            setMetering(deviceId, 0, 0, 0);
        }
    }

    clear();
    return {
        isCurrent: () => owners.get(deviceId) === owner,
        publish(reading: { peakLeft: number; peakRight: number; activeVoices: number }): void {
            if (owners.get(deviceId) !== owner) {
                return;
            }
            const state = crumbsStore.value?.[deviceId];
            if (
                !state ||
                (state.peakLeft === reading.peakLeft &&
                    state.peakRight === reading.peakRight &&
                    state.activeVoices === reading.activeVoices)
            ) {
                return;
            }
            setMetering(deviceId, reading.peakLeft, reading.peakRight, reading.activeVoices);
        },
        clear,
        release(): void {
            if (owners.get(deviceId) !== owner) {
                return;
            }
            clear();
            owners.delete(deviceId);
        },
    };
}

export function retireCrumbsTelemetry(): void {
    owners.clear();
}
