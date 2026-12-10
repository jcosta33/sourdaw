import { describe, expect, it } from 'vitest';

import { type PluginParameter } from '../../../repositories/pluginBridge/types';
import { toExternalPluginParameters } from '../toExternalPluginParameters';

const wireParameter = (overrides: Partial<PluginParameter>): PluginParameter => ({
    id: 1,
    name: 'Param',
    value: 0.5,
    default_value: 0,
    min_value: 0,
    max_value: 1,
    unit: null,
    is_automatable: true,
    display_text: null,
    step_count: 0,
    is_list: false,
    is_read_only: false,
    ...overrides,
});

describe('toExternalPluginParameters', () => {
    it('maps the live display text, step count and flags onto the camelCase contract', () => {
        const [parameter] = toExternalPluginParameters([
            wireParameter({
                id: 4,
                display_text: '1.20 kHz',
                step_count: 3,
                is_list: true,
                is_read_only: true,
                is_automatable: false,
            }),
        ]);

        expect(parameter).toMatchObject({
            id: 4,
            displayText: '1.20 kHz',
            stepCount: 3,
            isList: true,
            isReadOnly: true,
            isAutomatable: false,
        });
    });

    it('keeps an absent display text as null and an absent unit as the empty string', () => {
        const [parameter] = toExternalPluginParameters([wireParameter({})]);

        expect(parameter?.displayText).toBeNull();
        expect(parameter?.unit).toBe('');
    });

    it.each([
        { wire: 'value', read: 'value' },
        { wire: 'default_value', read: 'defaultValue' },
        { wire: 'min_value', read: 'minValue' },
        { wire: 'max_value', read: 'maxValue' },
    ] as const)('reads a null $wire, how the wire sends a non-finite number, as NaN', ({ wire, read }) => {
        const [parameter] = toExternalPluginParameters([wireParameter({ [wire]: null })]);

        expect(parameter?.[read]).toBeNaN();
    });

    it('keeps a finite number of every numeric field as it is', () => {
        const [parameter] = toExternalPluginParameters([
            wireParameter({ value: 0.25, default_value: -1, min_value: -2, max_value: 3 }),
        ]);

        expect(parameter).toMatchObject({ value: 0.25, defaultValue: -1, minValue: -2, maxValue: 3 });
    });

    it('keeps a real zero in every numeric field and does not read it as a non-finite number', () => {
        const [parameter] = toExternalPluginParameters([
            wireParameter({ value: 0, default_value: 0, min_value: 0, max_value: 0 }),
        ]);

        expect(parameter?.value).toBe(0);
        expect(parameter?.defaultValue).toBe(0);
        expect(parameter?.minValue).toBe(0);
        expect(parameter?.maxValue).toBe(0);
    });
});
