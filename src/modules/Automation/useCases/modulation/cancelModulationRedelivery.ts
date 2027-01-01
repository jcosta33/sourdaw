import { modulationRedelivery } from './modulationSlewState';

export function cancelModulationRedelivery(trackId: string, deviceId: string, paramId: string): void {
    modulationRedelivery.delete(`${trackId} ${deviceId} ${paramId}`);
}
