import { DEFAULT_PATCH } from '../../models/GrinderPatch';

import { createGrinderParameterControl } from './createGrinderParameterControl';

export function createGrinderGainControl(deviceId: string, show: (value: number | undefined) => void) {
    return createGrinderParameterControl(
        deviceId,
        { id: 'gain', defaultValue: DEFAULT_PATCH.gain, name: 'Gain' },
        show
    );
}
