import { isProcessorScalarValue } from '../models/ProcessorScalarControls';

export function isYeastScalarControlValue(type: string, id: string, value: number): boolean {
    return isProcessorScalarValue(type, id, value);
}
