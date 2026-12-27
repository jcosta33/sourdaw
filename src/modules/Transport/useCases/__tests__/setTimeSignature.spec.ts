import { beforeEach, describe, it, expect, vi } from 'vitest';

import { defaultTransportState } from '../../models/TransportState';
import { getTransportState } from '../../repositories/transport/getTransportState';
import { updateTransportState } from '../../repositories/transport/updateTransportState';
import { timeSignatureMapStore } from '../../stores/timeSignatureMapStore';
import { setTimeSignature } from '../setTimeSignature';

vi.mock('../../repositories/transport/getTransportState');
vi.mock('../../repositories/transport/updateTransportState');

describe('setTimeSignature', () => {
    beforeEach(() => {
        timeSignatureMapStore.set({ changes: [] });
    });

    it('should ignore invalid numerator or denominator', () => {
        vi.mocked(getTransportState).mockReturnValue({ ...defaultTransportState });
        timeSignatureMapStore.set({
            changes: [{ id: 'ts-0', beat: 0, numerator: 4, denominator: 4 }],
        });

        setTimeSignature(0, 4);
        setTimeSignature(4, 3);

        expect(updateTransportState).not.toHaveBeenCalled();
        expect(timeSignatureMapStore.value?.changes).toEqual([{ id: 'ts-0', beat: 0, numerator: 4, denominator: 4 }]);
    });

    it('should reject a NaN numerator instead of writing it through', () => {
        // `numerator < 1 || numerator > 32` is false for NaN — both comparisons
        // are false — so a bad upstream `parseInt` used to reach the store.
        vi.mocked(getTransportState).mockReturnValue({ ...defaultTransportState });

        setTimeSignature(NaN, 4);

        expect(updateTransportState).not.toHaveBeenCalled();
    });

    it('should reject a non-integer numerator', () => {
        vi.mocked(getTransportState).mockReturnValue({ ...defaultTransportState });

        setTimeSignature(4.5, 4);

        expect(updateTransportState).not.toHaveBeenCalled();
    });

    it('should update numerator and denominator when valid', () => {
        vi.mocked(getTransportState).mockReturnValue({ ...defaultTransportState });

        setTimeSignature(6, 8);

        expect(updateTransportState).toHaveBeenCalledWith({
            timeSignatureNumerator: 6,
            timeSignatureDenominator: 8,
        });
    });

    it('should align an existing beat-0 change in place and leave later changes untouched', () => {
        vi.mocked(getTransportState).mockReturnValue({ ...defaultTransportState });
        timeSignatureMapStore.set({
            changes: [
                { id: 'ts-0', beat: 0, numerator: 4, denominator: 4 },
                { id: 'ts-148', beat: 148, numerator: 6, denominator: 8 },
                { id: 'ts-160', beat: 160, numerator: 4, denominator: 4 },
            ],
        });

        setTimeSignature(3, 4);

        expect(timeSignatureMapStore.value?.changes).toEqual([
            { id: 'ts-0', beat: 0, numerator: 3, denominator: 4 },
            { id: 'ts-148', beat: 148, numerator: 6, denominator: 8 },
            { id: 'ts-160', beat: 160, numerator: 4, denominator: 4 },
        ]);
    });

    it('should not add a beat-0 change when the map has none', () => {
        vi.mocked(getTransportState).mockReturnValue({ ...defaultTransportState });
        timeSignatureMapStore.set({
            changes: [
                { id: 'ts-148', beat: 148, numerator: 6, denominator: 8 },
                { id: 'ts-160', beat: 160, numerator: 4, denominator: 4 },
            ],
        });

        setTimeSignature(3, 4);

        expect(timeSignatureMapStore.value?.changes).toEqual([
            { id: 'ts-148', beat: 148, numerator: 6, denominator: 8 },
            { id: 'ts-160', beat: 160, numerator: 4, denominator: 4 },
        ]);
    });
});
