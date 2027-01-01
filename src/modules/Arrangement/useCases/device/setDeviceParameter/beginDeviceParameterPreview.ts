import {
    acquireDeviceParameterPreview,
    ownsDeviceParameterPreview,
    releaseDeviceParameterPreview,
    updateDeviceParameterPreview,
} from '../../../stores/deviceParameterGesturePreview';

export function beginDeviceParameterPreview(key: string, owner: symbol, isCurrent: () => boolean) {
    acquireDeviceParameterPreview(key, owner, isCurrent);
    return {
        owns: () => ownsDeviceParameterPreview(key, owner),
        update: (nextValue: number) => updateDeviceParameterPreview(key, owner, nextValue),
        release: () => releaseDeviceParameterPreview(key, owner),
    };
}
