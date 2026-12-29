import { describe, expect, it } from 'vitest';

import { readTrackMidiFxCommittedValue, type TrackMidiFxDevice } from '../trackMidiFxDevice';

function makeDevice(
    type: TrackMidiFxDevice['type'],
    parameterValues: Readonly<Record<string, number>>
): TrackMidiFxDevice {
    return {
        id: 'fx-1',
        type,
        bypassed: false,
        parameterValues,
    };
}

describe('readTrackMidiFxCommittedValue', () => {
    it('returns clamped committed values or range fallbacks for known parameters', () => {
        expect(readTrackMidiFxCommittedValue(makeDevice('arp', { rate: 0.5 }), 'rate')).toBe(0.5);
        expect(readTrackMidiFxCommittedValue(makeDevice('arp', { rate: 5 }), 'rate')).toBe(1);
        expect(readTrackMidiFxCommittedValue(makeDevice('arp', { rate: 0 }), 'rate')).toBe(0.125);
        expect(readTrackMidiFxCommittedValue(makeDevice('arp', {}), 'rate')).toBe(0.25);
        expect(readTrackMidiFxCommittedValue(makeDevice('arp', { rate: Number.NaN }), 'rate')).toBe(0.25);
    });

    it('returns finite stored values for unknown parameters and undefined when unset or non-finite', () => {
        expect(readTrackMidiFxCommittedValue(makeDevice('arp', { customParam: 42 }), 'customParam')).toBe(42);
        expect(readTrackMidiFxCommittedValue(makeDevice('arp', {}), 'customParam')).toBeUndefined();
        expect(
            readTrackMidiFxCommittedValue(makeDevice('arp', { customParam: Number.NaN }), 'customParam')
        ).toBeUndefined();
        expect(
            readTrackMidiFxCommittedValue(makeDevice('arp', { customParam: Number.POSITIVE_INFINITY }), 'customParam')
        ).toBeUndefined();
    });
});
