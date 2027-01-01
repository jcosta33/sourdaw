/**
 * The registered-parameter state a channel's controllers leave, read through
 * the decoder live input and stored playback share.
 */

import { describe, expect, it } from 'vitest';

import { decodeRegisteredParameterState } from '../decodeRegisteredParameterState';

const cc = (controller: number, value: number) => ({ controller, value });

describe('decodeRegisteredParameterState', () => {
    it('reads a fresh channel as selecting nothing with no data', () => {
        expect(decodeRegisteredParameterState([])).toEqual({
            kind: null,
            selectedMsb: 0,
            selectedLsb: 0,
            dataEntryMsb: 0,
            dataEntryLsb: 0,
            bendRangeSemitones: undefined,
        });
    });

    it('zeroes the other half of the selection when the kind switches', () => {
        const state = decodeRegisteredParameterState([cc(101, 9), cc(100, 4), cc(99, 5)]);

        expect(state).toMatchObject({ kind: 'nrpn', selectedMsb: 5, selectedLsb: 0 });
    });

    it('keeps the other half of the selection while the kind stays', () => {
        const state = decodeRegisteredParameterState([cc(99, 9), cc(98, 4), cc(99, 5)]);

        expect(state).toMatchObject({ kind: 'nrpn', selectedMsb: 5, selectedLsb: 4 });
    });

    it('zeroes the data bytes on every select', () => {
        const state = decodeRegisteredParameterState([cc(101, 0), cc(100, 0), cc(6, 5), cc(38, 10), cc(101, 0)]);

        expect(state).toMatchObject({ dataEntryMsb: 0, dataEntryLsb: 0, bendRangeSemitones: 5.1 });
    });

    it('composes the bend range from Data Entry MSB then LSB on RPN 0:0', () => {
        const state = decodeRegisteredParameterState([cc(101, 0), cc(100, 0), cc(6, 5), cc(38, 10)]);

        expect(state).toMatchObject({ dataEntryMsb: 5, dataEntryLsb: 10, bendRangeSemitones: 5.1 });
    });

    it('ignores a Data Entry when nothing is selected', () => {
        const state = decodeRegisteredParameterState([cc(6, 12), cc(38, 7)]);

        expect(state).toMatchObject({ kind: null, dataEntryMsb: 0, dataEntryLsb: 0 });
    });

    it.each([
        ['Null RPN', [cc(101, 127), cc(100, 127)]],
        ['Null NRPN', [cc(99, 127), cc(98, 127)]],
    ])('ignores a Data Entry after the %s', (_name, select) => {
        const state = decodeRegisteredParameterState([...select, cc(6, 12), cc(38, 7)]);

        expect(state).toMatchObject({ dataEntryMsb: 0, dataEntryLsb: 0, bendRangeSemitones: undefined });
    });
});
