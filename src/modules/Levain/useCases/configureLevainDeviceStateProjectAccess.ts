import {
    setLevainDeviceStateProjectAccess,
    type LevainDeviceStateProjectAccess,
} from '../stores/levainDeviceStateProjectAccess';

/** Bind committed membership before device-state persistence starts; a later fill replaces it. */
export function configureLevainDeviceStateProjectAccess(next: LevainDeviceStateProjectAccess): void {
    setLevainDeviceStateProjectAccess(next);
}
