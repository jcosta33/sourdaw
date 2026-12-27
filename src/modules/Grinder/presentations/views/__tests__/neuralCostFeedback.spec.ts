import { describe, expect, it } from 'vitest';

import { getGrinderNeuralCostFeedback } from '../neuralCostFeedback';

describe('getGrinderNeuralCostFeedback', () => {
    it('marks pending and non-finite estimates unavailable', () => {
        expect(getGrinderNeuralCostFeedback('circuit', 0)).toBe('Estimated neural cost unavailable (inactive)');
        expect(getGrinderNeuralCostFeedback('hybrid', 0)).toBe('Estimated neural cost unavailable');
        expect(getGrinderNeuralCostFeedback('capture', Number.NaN)).toBe('Estimated neural cost unavailable');
        expect(getGrinderNeuralCostFeedback('capture', Number.POSITIVE_INFINITY)).toBe(
            'Estimated neural cost unavailable'
        );
    });

    it('rounds estimates and marks Circuit inactive', () => {
        expect(getGrinderNeuralCostFeedback('circuit', 48)).toBe('Estimated neural cost 48% (inactive)');
        expect(getGrinderNeuralCostFeedback('capture', 48)).toBe('Estimated neural cost 48%');
        expect(getGrinderNeuralCostFeedback('hybrid', 34.56)).toBe('Estimated neural cost 35%');
    });
});
