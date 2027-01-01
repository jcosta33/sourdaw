import { useLayoutEffect, useState } from 'react';

import {
    createGrinderParameterControl,
    type GrinderKnobParameter,
} from '../../useCases/grinderParamBridge/createGrinderParameterControl';

export function useGrinderParameterControl(deviceId: string, parameter: GrinderKnobParameter) {
    const [preview, setPreview] = useState<number>();
    const [control] = useState(() => createGrinderParameterControl(deviceId, parameter, setPreview));
    useLayoutEffect(() => control.connect(), [control]);
    return { preview, control };
}
