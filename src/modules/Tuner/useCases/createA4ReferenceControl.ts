import { createDeviceParameterControl } from '#/modules/Arrangement/useCases';
import { captureDeviceParameterRuntimeWriteAuthority } from '#/modules/AudioEngine/useCases';

import { A4_REFERENCE_PARAM_ID, DEFAULT_A4_REFERENCE_HZ } from '../models/A4Reference';

export function createA4ReferenceControl(deviceId: string, show: (value: number | undefined) => void) {
    return createDeviceParameterControl(
        deviceId,
        {
            deviceType: 'native-scoring',
            id: A4_REFERENCE_PARAM_ID,
            defaultValue: DEFAULT_A4_REFERENCE_HZ,
            captureRuntimeAuthority: captureDeviceParameterRuntimeWriteAuthority,
            failureMessage: 'Unable to change Concert A reference',
            cancelQueuedWrite: () => undefined,
        },
        show
    );
}
