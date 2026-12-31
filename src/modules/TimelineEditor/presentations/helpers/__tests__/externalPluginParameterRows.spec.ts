import { describe, expect, it } from 'vitest';

import { type ExternalPluginParameter } from '#/modules/PluginHost/stores';

import {
    buildExternalPluginParameterRows,
    filterExternalPluginParameterRows,
    printExternalPluginTypedValue,
    readExternalPluginTypedValue,
    resolveExternalPluginParameterStatus,
    resolveExternalPluginSliderBounds,
    resolveExternalPluginSliderValue,
} from '../externalPluginParameterRows';

const parameter = (overrides: Partial<ExternalPluginParameter>): ExternalPluginParameter => ({
    id: 1,
    name: 'Param',
    value: 0,
    defaultValue: 0,
    minValue: 0,
    maxValue: 1,
    unit: '',
    isAutomatable: true,
    displayText: null,
    stepCount: 0,
    isList: false,
    isReadOnly: false,
    ...overrides,
});

describe('buildExternalPluginParameterRows', () => {
    it.each([
        { name: 'a step count of 1 is a toggle', overrides: { stepCount: 1 }, kind: 'toggle' },
        { name: 'a step count above 1 is stepped', overrides: { stepCount: 3 }, kind: 'stepped' },
        { name: 'a list with no step count is continuous', overrides: { isList: true }, kind: 'continuous' },
        {
            name: 'a list with a step count of 1 is a toggle',
            overrides: { stepCount: 1, isList: true },
            kind: 'toggle',
        },
        { name: 'no step count and no list is continuous', overrides: {}, kind: 'continuous' },
    ])('$name', ({ overrides, kind }) => {
        const [row] = buildExternalPluginParameterRows([parameter({ id: 4, maxValue: 7, ...overrides })]);
        expect(row?.kind).toBe(kind);
    });

    it('steps a stepped control by its range over its step count and a continuous one finely across the range', () => {
        const rows = buildExternalPluginParameterRows([
            parameter({ id: 1, maxValue: 1, stepCount: 4 }),
            parameter({ id: 2, maxValue: 7, stepCount: 7 }),
            parameter({ id: 3, maxValue: 7, stepCount: 7, isList: true }),
            parameter({ id: 4, minValue: 20, maxValue: 20020 }),
        ]);
        expect(rows.map((row) => row.step)).toEqual([0.25, 1, 1, 20]);
    });

    it('still classifies and steps a finite stepped range by its step count', () => {
        const rows = buildExternalPluginParameterRows([
            parameter({ id: 1, minValue: 0, maxValue: 1, stepCount: 1 }),
            parameter({ id: 2, minValue: 0, maxValue: 12, stepCount: 12 }),
            parameter({ id: 3, minValue: -2, maxValue: 2, stepCount: 4 }),
        ]);

        expect(rows.map((row) => row.kind)).toEqual(['toggle', 'stepped', 'stepped']);
        expect(rows.map((row) => row.step)).toEqual([1, 1, 1]);
    });

    it('steps a continuous control with a non-finite range finely and never by NaN', () => {
        const rows = buildExternalPluginParameterRows([
            parameter({ id: 1, minValue: Number.NaN, maxValue: 1 }),
            parameter({ id: 2, minValue: 0, maxValue: Number.NaN }),
            parameter({ id: 3, minValue: Number.NEGATIVE_INFINITY, maxValue: Number.POSITIVE_INFINITY }),
            parameter({ id: 4, minValue: 0, maxValue: Number.POSITIVE_INFINITY }),
        ]);

        expect(rows.map((row) => row.kind)).toEqual(['continuous', 'continuous', 'continuous', 'continuous']);
        expect(rows.map((row) => row.step)).toEqual([0.001, 0.001, 0.001, 0.001]);
    });

    it('builds the row of a continuous parameter whose current value is NaN without throwing', () => {
        const rows = buildExternalPluginParameterRows([parameter({ id: 1, value: Number.NaN })]);

        expect(rows).toHaveLength(1);
        expect(rows[0]?.value).toBeNaN();
        expect(rows[0]?.valueText).toBe('NaN');
    });

    it('lets a 0..1 list with no step count reach values between its ends', () => {
        const [row] = buildExternalPluginParameterRows([parameter({ id: 1, isList: true })]);

        expect(row?.kind).toBe('continuous');
        expect(row?.step).toBeLessThan(1);
    });

    it('shows a normalized stepped value as its step index and a plain stepped value rounded', () => {
        const normalized = buildExternalPluginParameterRows([parameter({ id: 1, value: 3 / 7, stepCount: 7 })], {
            valuesAreNormalized: true,
        });
        const plain = buildExternalPluginParameterRows([parameter({ id: 2, value: 3, maxValue: 7, stepCount: 7 })]);

        expect(normalized[0]?.valueText).toBe('3');
        expect(plain[0]?.valueText).toBe('3');
    });

    it('carries the read-only flag so the control can be disabled', () => {
        const rows = buildExternalPluginParameterRows([parameter({ id: 1, isReadOnly: true }), parameter({ id: 2 })]);
        expect(rows.map((row) => row.readOnly)).toEqual([true, false]);
    });

    it('shows the plugin display text when it has one and the plain number with its unit when it has none', () => {
        const rows = buildExternalPluginParameterRows([
            parameter({ id: 1, value: 0.43, minValue: 20, maxValue: 20000, unit: 'Hz', displayText: '1.20 kHz' }),
            parameter({ id: 2, value: 440, minValue: 20, maxValue: 20000, unit: 'Hz' }),
            parameter({ id: 3, value: 0.12345 }),
            parameter({ id: 4, value: 3, maxValue: 7, stepCount: 7 }),
        ]);
        expect(rows.map((row) => row.valueText)).toEqual(['1.20 kHz', '440 Hz', '0.123', '3']);
        expect(rows.map((row) => row.displayText)).toEqual(['1.20 kHz', null, null, null]);
    });

    it.each([
        { span: 1, value: 0.12345, expected: '0.123' },
        { span: 10, value: 3.14159, expected: '3.14' },
        { span: 100, value: 42.4567, expected: '42.5' },
        { span: 1000, value: 440.6, expected: '441' },
        { span: 20000, value: 8000.4, expected: '8000' },
    ])(
        'shows a continuous value over a span of $span with the precision that span deserves',
        ({ span, value, expected }) => {
            const [row] = buildExternalPluginParameterRows([parameter({ id: 1, value, maxValue: span })]);

            expect(row?.valueText).toBe(expected);
        }
    );

    it('keeps the unit unless the values are normalized, where it describes a different number', () => {
        const hertz = [parameter({ id: 2, value: 0.004, unit: 'Hz' })];

        const plain = buildExternalPluginParameterRows(hertz, { valuesAreNormalized: false });
        const normalized = buildExternalPluginParameterRows(hertz, { valuesAreNormalized: true });

        expect(plain[0]?.valueText).toBe('0.004 Hz');
        expect(normalized[0]?.valueText).toBe('0.004');
    });
});

describe('filterExternalPluginParameterRows', () => {
    const rows = buildExternalPluginParameterRows([
        parameter({ id: 1, name: 'Filter Cutoff' }),
        parameter({ id: 2, name: 'Resonance' }),
    ]);

    it.each([
        { query: 'cutoff', expected: [1] },
        { query: '  RESO ', expected: [2] },
        { query: '', expected: [1, 2] },
        { query: 'zzz', expected: [] },
    ])('query "$query" keeps $expected', ({ query, expected }) => {
        expect(filterExternalPluginParameterRows(rows, query).map((row) => row.id)).toEqual(expected);
    });
});

describe('resolveExternalPluginParameterStatus', () => {
    const device = { name: 'Reverb', externalPluginId: 'p', externalInstanceId: 'i' };
    const active = { status: 'active' as const };

    it.each([
        {
            name: 'a device with no instance',
            input: {
                device: { name: 'Reverb', externalPluginId: 'p' },
                pluginSupported: true,
                activation: active,
                parameterCount: 3,
            },
            kind: 'not-loaded',
        },
        {
            name: 'a plugin absent from the supported scan',
            input: { device, pluginSupported: false, activation: active, parameterCount: 3 },
            kind: 'not-loaded',
        },
        {
            name: 'an instance with no activation',
            input: { device, pluginSupported: true, activation: undefined, parameterCount: 3 },
            kind: 'not-loaded',
        },
        {
            name: 'a loading instance',
            input: { device, pluginSupported: true, activation: { status: 'loading' as const }, parameterCount: 3 },
            kind: 'loading',
        },
        {
            name: 'an active instance with no snapshot',
            input: { device, pluginSupported: true, activation: active, parameterCount: undefined },
            kind: 'unavailable',
        },
        {
            name: 'an active instance with zero parameters',
            input: { device, pluginSupported: true, activation: active, parameterCount: 0 },
            kind: 'empty',
        },
        {
            name: 'an active instance with parameters',
            input: { device, pluginSupported: true, activation: active, parameterCount: 3 },
            kind: 'list',
        },
    ])('$name resolves to $kind', ({ input, kind }) => {
        expect(resolveExternalPluginParameterStatus(input).kind).toBe(kind);
    });

    it('carries the failure message when no scanned plugin matched', () => {
        const status = resolveExternalPluginParameterStatus({
            device,
            pluginSupported: false,
            activation: { status: 'error', message: 'not among the scanned plugins' },
            parameterCount: undefined,
        });
        expect(status).toEqual({
            kind: 'failed',
            message: 'Reverb could not be started: not among the scanned plugins',
        });
    });

    it('carries the activation failure message', () => {
        const status = resolveExternalPluginParameterStatus({
            device,
            pluginSupported: true,
            activation: { status: 'error', message: 'bad binary' },
            parameterCount: undefined,
        });
        expect(status).toEqual({ kind: 'failed', message: 'Reverb could not be started: bad binary' });
    });
});

describe('external plugin slider values', () => {
    it('keeps finite bounds and falls back to 0, 100 and 1 where the plugin gives none', () => {
        expect(resolveExternalPluginSliderBounds({ min: -2, max: 2, step: 0.5 })).toEqual({
            min: -2,
            max: 2,
            step: 0.5,
        });
        expect(resolveExternalPluginSliderBounds({ min: Number.NaN, max: Number.POSITIVE_INFINITY, step: 0 })).toEqual({
            min: 0,
            max: 100,
            step: 1,
        });
    });

    it('rests a value that is no number in the middle of the travel', () => {
        const bounds = { min: 10, max: 20, step: 1 };

        expect(resolveExternalPluginSliderValue(12, bounds)).toBe(12);
        expect(resolveExternalPluginSliderValue(Number.NaN, bounds)).toBe(15);
    });

    it.each([
        { value: 0.1 + 0.2, expected: '0.3' },
        { value: 440, expected: '440' },
        { value: -0.5, expected: '-0.5' },
    ])('prints $value as "$expected"', ({ value, expected }) => {
        expect(printExternalPluginTypedValue(value)).toBe(expected);
    });

    it.each([
        { text: '0.6', kind: 'continuous' as const, expected: 0.6 },
        { text: '−0.6', kind: 'continuous' as const, expected: -0.6 },
        { text: '0.6', kind: 'stepped' as const, expected: 0.5 },
        { text: '   ', kind: 'continuous' as const, expected: null },
        { text: 'loud', kind: 'stepped' as const, expected: null },
    ])('reads "$text" for a $kind parameter as $expected', ({ text, kind, expected }) => {
        expect(readExternalPluginTypedValue(text, kind, { min: 0, max: 1, step: 0.25 })).toBe(expected);
    });
});
