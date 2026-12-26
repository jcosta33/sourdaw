import { describe, it, expect } from 'vitest';

import * as subject from '../getMasterSpectrumAnalyser';

describe('getMasterSpectrumAnalyser', () => {
    it('should export getMasterSpectrumAnalyser', () => {
        expect(subject.getMasterSpectrumAnalyser).toBeDefined();
        const kind = typeof subject.getMasterSpectrumAnalyser;
        expect(kind === 'function' || kind === 'object').toBe(true);
    });
});
