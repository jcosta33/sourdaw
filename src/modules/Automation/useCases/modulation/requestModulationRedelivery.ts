import { modulationRedelivery } from './modulationSlewState';

export function requestModulationRedelivery(
    trackId: string,
    deviceId: string,
    paramId: string,
    isCurrent: () => boolean
): void {
    modulationRedelivery.set(`${trackId} ${deviceId} ${paramId}`, isCurrent);
}

export function cancelModulationRedelivery(trackId: string, deviceId: string, paramId: string): void {
    modulationRedelivery.delete(`${trackId} ${deviceId} ${paramId}`);
}
