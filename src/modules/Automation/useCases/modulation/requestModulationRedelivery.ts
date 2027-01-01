import { modulationRedelivery } from './modulationSlewState';

export function requestModulationRedelivery(
    trackId: string,
    deviceId: string,
    paramId: string,
    isCurrent: () => boolean
): void {
    modulationRedelivery.set(`${trackId} ${deviceId} ${paramId}`, isCurrent);
}
