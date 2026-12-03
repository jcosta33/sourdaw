/** Fresh committed membership supplied by the composition root; no project snapshot is retained. */
export type LevainDeviceStateProjectAccess = {
    hasDevice: (ownerId: string, deviceId: string) => boolean;
    subscribe: (listener: () => void) => () => void;
};

let provider: LevainDeviceStateProjectAccess | null = null;

export function setLevainDeviceStateProjectAccess(next: LevainDeviceStateProjectAccess): void {
    provider = next;
}

export function getLevainDeviceStateProjectAccess(): LevainDeviceStateProjectAccess {
    if (provider === null) {
        throw new Error(
            'getLevainDeviceStateProjectAccess: no project access is registered; call configureLevainDeviceStateProjectAccess() from initLevainDeviceStateProjectAccess() in src/app/initLevainDeviceStateProjectAccess.ts'
        );
    }
    return provider;
}
