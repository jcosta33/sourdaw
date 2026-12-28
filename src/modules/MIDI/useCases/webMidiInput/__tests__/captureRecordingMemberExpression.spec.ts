import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    mpeEnabled: true,
}));

vi.mock('../../../repositories/webMidi/getMpeEnabled', () => ({
    getMpeEnabled: () => mocks.mpeEnabled,
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    getDefaultBendRangeSemitones: () => 48,
}));

import { memberExpressionState } from '../../../repositories/webMidi/memberExpressionState';
import { captureRecordingMemberExpression } from '../captureRecordingMemberExpression';

describe('captureRecordingMemberExpression', () => {
    beforeEach(() => {
        mocks.mpeEnabled = true;
        memberExpressionState.clear();
    });

    it('returns undefined when memberExpressionState only holds a centered pitchBend (0)', () => {
        memberExpressionState.set(3, { pitchBend: 0 });

        expect(captureRecordingMemberExpression(3)).toBeUndefined();
    });

    it('omits centered pitchBend and pitchBendRangeSemitones while preserving pressure and slide', () => {
        memberExpressionState.set(3, { pitchBend: 0, pressure: 80, slide: 30 });

        expect(captureRecordingMemberExpression(3)).toStrictEqual({
            pressure: 80,
            slide: 30,
        });
    });

    it('preserves non-zero pitchBend and its resolved pitchBendRangeSemitones', () => {
        memberExpressionState.set(3, { pitchBend: 4096 });

        expect(captureRecordingMemberExpression(3)).toStrictEqual({
            pitchBend: 4096,
            pitchBendRangeSemitones: 48,
        });
    });

    it('returns undefined when MPE is disabled', () => {
        mocks.mpeEnabled = false;
        memberExpressionState.set(3, { pitchBend: 4096, pressure: 80, slide: 30 });

        expect(captureRecordingMemberExpression(3)).toBeUndefined();
    });

    it('returns undefined for the zone master channel (0)', () => {
        mocks.mpeEnabled = true;
        memberExpressionState.set(0, { pitchBend: 4096, pressure: 80, slide: 30 });

        expect(captureRecordingMemberExpression(0)).toBeUndefined();
    });

    it('returns undefined when the member channel has no entry in memberExpressionState', () => {
        mocks.mpeEnabled = true;

        expect(captureRecordingMemberExpression(3)).toBeUndefined();
    });
});
