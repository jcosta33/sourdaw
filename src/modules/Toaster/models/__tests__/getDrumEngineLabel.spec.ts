import { describe, expect, it } from 'vitest';

import { getDrumEngineLabel } from '../getDrumEngineLabel';

describe('getDrumEngineLabel', () => {
    it.each([
        ['kick-analog', 'Analog'],
        ['snare-analog', 'Analog'],
        ['hihat-closed', 'Closed'],
        ['hihat-open', 'Open'],
        ['rimshot', 'Rimshot'],
        ['shaker', 'Shaker'],
        ['tom-808-mid', 'Tom 808'],
        ['cymbal', 'Cymbal'],
        ['cowbell', 'Cowbell'],
        ['clave', 'Clave'],
        ['fm-perc', 'FM'],
        ['tom', 'Tom'],
    ])('names %s "%s"', (engineType, label) => {
        expect(getDrumEngineLabel(engineType)).toBe(label);
    });

    it('shows an unknown saved type as its own name, tidied', () => {
        expect(getDrumEngineLabel('granular-zap_2')).toBe('Granular zap 2');
    });

    it('does not take a property every object has for an engine type', () => {
        expect(getDrumEngineLabel('constructor')).toBe('Constructor');
    });
});
