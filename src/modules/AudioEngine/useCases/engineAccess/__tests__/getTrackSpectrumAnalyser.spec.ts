import { describe, it, expect } from 'vitest';

import * as subject from '../getTrackSpectrumAnalyser';

describe('getTrackSpectrumAnalyser', () => {
    it('should export getTrackSpectrumAnalyser', () => {
        expect(subject.getTrackSpectrumAnalyser).toBeDefined();
        const kind = typeof subject.getTrackSpectrumAnalyser;
        expect(kind === 'function' || kind === 'object').toBe(true);
    });
});
