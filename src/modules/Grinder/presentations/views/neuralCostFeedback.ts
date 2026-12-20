import { type GrinderEngineMode } from '../../models/GrinderPatch';

export function getGrinderNeuralCostFeedback(
    engineMode: GrinderEngineMode,
    estimatedPercent: number
): {
    percent: number | null;
    meterLabel: string;
    readout: string;
} {
    const percent = Number.isFinite(estimatedPercent) && estimatedPercent > 0 ? estimatedPercent : null;
    const inactive = engineMode === 'circuit' ? ' (inactive)' : '';
    const availability = percent === null ? ' unavailable' : '';
    const value = percent === null ? 'unavailable' : `${Math.round(percent)}%`;
    return {
        percent,
        meterLabel: `Estimated neural cost${availability}${inactive}`,
        readout: `Estimated neural cost ${value}${inactive}`,
    };
}
