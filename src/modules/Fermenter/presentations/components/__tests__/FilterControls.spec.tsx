/**
 * The Filter tab's keys and knobs: what is chosen, what is dimmed, what the values read and where they are
 * written.
 */
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { FERMENTER_PARAMS } from '../../../models/FermenterParams';
import { DEFAULT_PATCH, type FermenterPatch } from '../../../models/FermenterPatch';
import { FilterSection } from '../FilterSection';

const REASON = 'Only SVF and SEM have filter types.';

type Writes = ReturnType<typeof writers>;

function writers() {
    return {
        onModelChange: vi.fn(),
        onCutoffChange: vi.fn(),
        onResonanceChange: vi.fn(),
        onModeChange: vi.fn(),
        onEnvAmountChange: vi.fn(),
        onDriveChange: vi.fn(),
        onKeytrackChange: vi.fn(),
    };
}

function renderSection(overrides: Partial<FermenterPatch> = {}): Writes {
    const patch = { ...DEFAULT_PATCH, ...overrides };
    const writes = writers();
    render(
        <FilterSection
            model={patch.filterModel}
            cutoff={patch.filterCutoff}
            resonance={patch.filterResonance}
            mode={patch.filterMode}
            envAmount={patch.filterEnvAmount}
            drive={patch.filterDrive}
            keytrack={patch.filterKeytrack}
            readPatchValue={(key) => patch[key]}
            {...writes}
        />
    );
    return writes;
}

const typeKeys = () => within(screen.getByRole('group', { name: 'Filter type' })).getAllByRole('button');
const slider = (name: string) => screen.getByRole('slider', { name });
const pressed = (keys: HTMLElement[]) => keys.map((key) => key.getAttribute('aria-pressed'));

describe('Filter model keys', () => {
    it('are six, named in full, with the chosen one pressed', () => {
        renderSection({ filterModel: 4 });
        const keys = within(screen.getByRole('group', { name: 'Filter model' })).getAllByRole('button');

        expect(keys.map((key) => key.textContent)).toEqual(['SVF', 'Moog', 'Diode', 'Formant', 'MS-20', 'SEM']);
        expect(keys[4]).toHaveAccessibleName('MS-20 (Grit)');
        expect(pressed(keys)).toEqual(['false', 'false', 'false', 'false', 'true', 'false']);
    });

    it('show the default model for a stored value that is no number', () => {
        renderSection({ filterModel: Number.NaN });

        expect(screen.getByRole('button', { name: 'SVF (Clean)' })).toHaveAttribute('aria-pressed', 'true');
    });
});

describe('Filter type keys', () => {
    it.each([
        ['SVF', 0, ['Low', 'High', 'Band', 'Notch'], ['Low Pass', 'High Pass', 'Band Pass', 'Notch']],
        ['SEM', 5, ['Low', 'Low notch', 'High notch', 'High'], ['Low', 'Low notch', 'High notch', 'High']],
    ])('are live for %s under its own names', (_model, filterModel, printed, spoken) => {
        const writes = renderSection({ filterModel, filterMode: 2 });
        const keys = typeKeys();

        expect(keys.map((key) => key.textContent)).toEqual(printed);
        for (const [index, key] of keys.entries()) {
            expect(key).toHaveAccessibleName(spoken[index]);
            expect(key).not.toHaveAccessibleDescription();
        }
        expect(pressed(keys)).toEqual(['false', 'false', 'true', 'false']);
        fireEvent.click(keys[1]!);
        expect(writes.onModeChange).toHaveBeenCalledWith(1);
    });

    it.each([1, 2, 3, 4])('are dimmed for model %i with the reason, and still set the type', (filterModel) => {
        const writes = renderSection({ filterModel, filterMode: 2 });
        const keys = typeKeys();

        for (const key of keys) {
            expect(key).toHaveAccessibleDescription(REASON);
            expect(key).toBeEnabled();
            expect(key).not.toHaveAttribute('aria-disabled');
        }
        expect(pressed(keys)).toEqual(['false', 'false', 'true', 'false']);
        expect(keys[2]!.firstElementChild).toHaveClass('text-text-tertiary');
        fireEvent.click(keys[3]!);
        expect(writes.onModeChange).toHaveBeenCalledWith(3);
    });
});

describe('Filter knobs', () => {
    it.each([
        ['Cutoff', 'filterCutoff', 'onCutoffChange', 10],
        ['Resonance', 'filterResonance', 'onResonanceChange', 0.1],
        ['Drive', 'filterDrive', 'onDriveChange', 0.1],
        ['Envelope', 'filterEnvAmount', 'onEnvAmountChange', 0.01],
        ['Key track', 'filterKeytrack', 'onKeytrackChange', 0.01],
    ] as const)('writes %s through its own route, in its own range', (name, id, route, step) => {
        const writes = renderSection();
        const definition = FERMENTER_PARAMS.find((param) => param.id === id)!;
        const knob = slider(name);

        expect(knob).toHaveAttribute('aria-valuemin', String(definition.min));
        expect(knob).toHaveAttribute('aria-valuemax', String(definition.max));
        expect(DEFAULT_PATCH[id]).toBe(definition.default);
        fireEvent.keyDown(knob, { key: 'ArrowUp' });
        fireEvent.keyUp(knob, { key: 'ArrowUp' });

        expect(vi.mocked(writes[route]).mock.lastCall?.[0]).toBeCloseTo(DEFAULT_PATCH[id] + step, 5);
        const others = Object.entries(writes).filter(([other]) => other !== route);
        for (const [, write] of others) {
            expect(write).not.toHaveBeenCalled();
        }
    });

    it.each([
        ['Cutoff', { filterCutoff: 5000 }, '5.0 kHz', '5000 Hz'],
        ['Cutoff', { filterCutoff: 845.6 }, '846 Hz', '845.6 Hz'],
        ['Resonance', { filterResonance: 1 }, '1.0', '1.0'],
        ['Resonance', { filterResonance: 2.34 }, '2.3', '2.34'],
        ['Drive', { filterDrive: 0 }, '0.0', '0.0'],
        ['Envelope', { filterEnvAmount: 0.5 }, '+50%', '+50%'],
        ['Envelope', { filterEnvAmount: -0.25 }, '−25%', '−25%'],
        ['Key track', { filterKeytrack: 0.4 }, '40%', '40%'],
    ])('reads %s as text', (name, patch, printed, spoken) => {
        renderSection(patch);

        expect(slider(name)).toHaveAttribute('aria-valuetext', spoken);
        expect(slider(name).closest('[data-slot="device-knob"]')).toHaveTextContent(`${name}${printed}`);
    });

    it('reads a stored value that is no number as the default', () => {
        renderSection({ filterCutoff: Number.NaN, filterKeytrack: Number.NaN });

        expect(slider('Cutoff')).toHaveAttribute('aria-valuenow', '5000');
        expect(slider('Key track')).toHaveAttribute('aria-valuetext', '0%');
    });

    it('stand in three named groups', () => {
        renderSection();
        const names = (group: string) =>
            within(screen.getByRole('group', { name: group }))
                .getAllByRole('slider')
                .map((knob) => knob.getAttribute('aria-label'));

        expect(names('Filter')).toEqual(['Cutoff', 'Resonance', 'Drive']);
        expect(names('Movement')).toEqual(['Envelope', 'Key track']);
        expect(screen.getByRole('group', { name: 'Type' })).toContainElement(typeKeys()[0]!);
    });
});
