import { PROCESSOR_TYPES } from '../models/ProcessorCatalog';
import { PROCESSOR_SCALAR_CONTROLS } from '../models/ProcessorScalarControls';

import { readYeastDeviceRack } from './readYeastDeviceRack';

/** Reads saved scalar panel state for exactly one project device, without selecting it. */
export function readYeastDeviceScalarControls(deviceId: string) {
    if (deviceId.trim().length === 0) {
        return null;
    }
    const rack = readYeastDeviceRack(deviceId);
    if (!rack) {
        return null;
    }
    return {
        deviceId,
        processorTypes: PROCESSOR_TYPES.map(({ type, name }) => ({ type, name })),
        processors: rack.processors.map((processor) => ({
            id: processor.id,
            type: processor.type,
            name: processor.name,
            bypassed: processor.bypassed,
            parameters: PROCESSOR_SCALAR_CONTROLS[processor.type].map((control) => {
                const saved = processor.params?.[control.id];
                if (control.kind === 'choice') {
                    return {
                        ...control,
                        options: control.options.map(({ value, label }) => ({ value, label })),
                        value: saved ?? control.defaultValue,
                        valuePresent: saved !== undefined,
                    };
                }
                return {
                    kind: control.kind,
                    id: control.id,
                    label: control.label,
                    defaultValue: control.defaultValue,
                    min: control.min,
                    max: control.max,
                    step: control.step,
                    unit: control.unit,
                    format: control.format,
                    value: saved ?? control.defaultValue,
                    valuePresent: saved !== undefined,
                };
            }),
        })),
    };
}
