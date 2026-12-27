import { type GrinderEngineMode } from '../../models/GrinderPatch';

export function getGrinderNeuralCostFeedback(engineMode: GrinderEngineMode, estimatedPercent: number): string {
    const value =
        Number.isFinite(estimatedPercent) && estimatedPercent > 0 ? `${Math.round(estimatedPercent)}%` : 'unavailable';
    const inactive = engineMode === 'circuit' ? ' (inactive)' : '';

    return `Estimated neural cost ${value}${inactive}`;
}
