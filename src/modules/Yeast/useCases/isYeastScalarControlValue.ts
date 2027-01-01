import { isProcessorScalarValue, isProcessorScalarWriteEffective } from '../models/ProcessorScalarControls';

export function isYeastScalarControlValue(
    type: string,
    id: string,
    value: number,
    params?: Readonly<Record<string, number>>
): boolean {
    return isProcessorScalarValue(type, id, value) && isProcessorScalarWriteEffective(type, id, params);
}
