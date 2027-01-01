import { describe, expect, it } from 'vitest';

import cases from '../../../../../crates/daw-dsp/tests/fixtures/crust_attack_ramp.json';
import { getCrustEffectiveAttackMs } from '../getCrustEffectiveAttackMs';

describe('getCrustEffectiveAttackMs', () => {
    it.each(cases)('matches the limiter ramp at $sampleRate Hz with true peak $truePeak', (testCase) => {
        const { attack, lookahead, truePeak, sampleRate, samples } = testCase;

        expect(getCrustEffectiveAttackMs(attack, lookahead, truePeak, sampleRate)).toBeCloseTo(
            (samples / sampleRate) * 1000
        );
    });
});
