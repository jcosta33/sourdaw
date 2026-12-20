import { describe, expect, it } from 'vitest';

import { getGrinderNeuralCostFeedback } from '../neuralCostFeedback';

describe('getGrinderNeuralCostFeedback', () => {
    it('marks pending and non-finite estimates unavailable', () => {
        expect(getGrinderNeuralCostFeedback('circuit', 0)).toEqual({
            percent: null,
            meterLabel: 'Estimated neural cost unavailable (inactive)',
            readout: 'Estimated neural cost unavailable (inactive)',
        });
        expect(getGrinderNeuralCostFeedback('hybrid', 0)).toEqual({
            percent: null,
            meterLabel: 'Estimated neural cost unavailable',
            readout: 'Estimated neural cost unavailable',
        });
        expect(getGrinderNeuralCostFeedback('capture', Number.NaN).percent).toBeNull();
        expect(getGrinderNeuralCostFeedback('capture', Number.POSITIVE_INFINITY).percent).toBeNull();
    });

    it('retains the estimate while rounding only the readout', () => {
        expect(getGrinderNeuralCostFeedback('circuit', 48)).toEqual({
            percent: 48,
            meterLabel: 'Estimated neural cost (inactive)',
            readout: 'Estimated neural cost 48% (inactive)',
        });
        expect(getGrinderNeuralCostFeedback('capture', 48)).toEqual({
            percent: 48,
            meterLabel: 'Estimated neural cost',
            readout: 'Estimated neural cost 48%',
        });
        expect(getGrinderNeuralCostFeedback('hybrid', 34.56)).toEqual({
            percent: 34.56,
            meterLabel: 'Estimated neural cost',
            readout: 'Estimated neural cost 35%',
        });
    });
});
