import { type LevainMacroParamId } from '../models/LevainMacros';

const observedSavedMacros = new Map<string, Partial<Record<LevainMacroParamId, number>>>();

export function recordObservedSavedMacros(deviceId: string, saved: Partial<Record<LevainMacroParamId, number>>): void {
    observedSavedMacros.set(deviceId, saved);
}

export function readObservedSavedMacros(deviceId: string): Partial<Record<LevainMacroParamId, number>> | undefined {
    return observedSavedMacros.get(deviceId);
}

export function clearObservedSavedMacros(deviceId: string): void {
    observedSavedMacros.delete(deviceId);
}
