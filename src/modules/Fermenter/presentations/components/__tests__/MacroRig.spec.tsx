import { fireEvent, render, screen, within } from '@testing-library/react';
import { useState, type ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

import {
    DEFAULT_PATCH,
    MACRO_LABELS,
    type FermenterMacroMapping,
    type FermenterMacroTarget,
} from '../../../models/FermenterPatch';
import { MacroRig } from '../MacroRig';

const OSC_LEVEL_TARGET: FermenterMacroTarget = {
    target: 'oscLevel',
    center: 0.8,
    depth: 0.5,
    min: 0,
    max: 1,
    curve: 'linear',
};

type RigSpies = {
    onMacroChange?: (index: number, value: number) => void;
    onMappingsChange?: (index: number, mappings: FermenterMacroMapping[]) => void;
};

/** The rig as the panel holds it: a mappings change comes back as the next mappings. */
function Rig({
    mappings,
    onMacroChange = vi.fn(),
    onMappingsChange = vi.fn(),
}: RigSpies & { mappings?: FermenterMacroMapping[] }): ReactElement {
    const [current, setCurrent] = useState(mappings);

    return (
        <MacroRig
            macros={[0.1, 0.64, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8]}
            mappings={current}
            onMacroChange={onMacroChange}
            onMappingsChange={(index, next) => {
                onMappingsChange(index, next);
                setCurrent(next);
            }}
        />
    );
}

const macroName = (name: string) => screen.getByRole('button', { name, pressed: undefined });
const knob = (name: string) => screen.getByRole('slider', { name });
const row = (name: RegExp) => screen.getByRole('button', { name });
const addKey = () => screen.getByRole('button', { name: 'Add target' });
const field = (name: string) => screen.getByRole<HTMLInputElement>('textbox', { name });
const heading = (name: string) => screen.getByRole('heading', { name });

function type(name: string, text: string): void {
    fireEvent.change(field(name), { target: { value: text } });
    fireEvent.blur(field(name));
}

function chooseMacro(name: string): void {
    fireEvent.click(macroName(name));
}

describe('MacroRig macros', () => {
    it('shows eight knobs that say their names and values', () => {
        render(<Rig />);

        expect(screen.getAllByRole('slider').map((element) => element.getAttribute('aria-label'))).toEqual([
            ...MACRO_LABELS,
        ]);
        expect(knob('Motion')).toHaveAttribute('aria-valuetext', '64%');
    });

    it('chooses the first macro at the start and another by its name', () => {
        render(<Rig />);
        expect(macroName('Brightness')).toHaveAttribute('aria-pressed', 'true');
        expect(heading('Brightness moves')).toBeInTheDocument();

        chooseMacro('Dirt');

        expect(macroName('Dirt')).toHaveAttribute('aria-pressed', 'true');
        expect(macroName('Brightness')).toHaveAttribute('aria-pressed', 'false');
        expect(heading('Dirt moves')).toBeInTheDocument();
    });

    it('turns a knob by its own index and keeps the chosen macro', () => {
        const onMacroChange = vi.fn();
        render(<Rig onMacroChange={onMacroChange} />);

        fireEvent.keyDown(knob('Dirt'), { key: 'ArrowUp' });

        expect(onMacroChange).toHaveBeenCalledExactlyOnceWith(3, 0.41);
        expect(macroName('Brightness')).toHaveAttribute('aria-pressed', 'true');
    });
});

describe('MacroRig moves', () => {
    it('lists the chosen macro’s targets with amount and curve, the first one chosen', () => {
        render(<Rig mappings={DEFAULT_PATCH.macroMappings} />);
        chooseMacro('Dirt');

        expect(row(/^Dist Drive, \+4\.0, Linear$/u)).toHaveAttribute('aria-pressed', 'true');
        expect(row(/^Dist Mix, \+28%, Linear$/u)).toHaveAttribute('aria-pressed', 'false');
        expect(screen.getByRole('combobox', { name: 'Target 1' })).toHaveValue('distDrive');
        expect(screen.getByRole('combobox', { name: 'Curve' })).toHaveValue('linear');
        expect(screen.getAllByRole('combobox')).toHaveLength(2);
    });

    it('moves the choice and the fields to the row that is pressed, which keeps focus', () => {
        render(<Rig mappings={DEFAULT_PATCH.macroMappings} />);
        chooseMacro('Dirt');
        const mix = row(/^Dist Mix/u);
        mix.focus();

        fireEvent.click(mix);

        expect(mix).toHaveAttribute('aria-pressed', 'true');
        expect(mix).toHaveFocus();
        expect(screen.getByRole('combobox', { name: 'Target 2' })).toHaveValue('distMix');
        expect(field('Center')).toHaveValue('27.5');
    });

    it('chooses the first row again after another macro', () => {
        render(<Rig mappings={DEFAULT_PATCH.macroMappings} />);
        chooseMacro('Dirt');
        fireEvent.click(row(/^Dist Mix/u));

        chooseMacro('Punch');

        expect(row(/^Comp Mix/u)).toHaveAttribute('aria-pressed', 'true');
    });

    it('keeps no control inside another', () => {
        const { container } = render(<Rig mappings={DEFAULT_PATCH.macroMappings} />);

        expect(container.querySelector('button button, button select, button input')).toBeNull();
    });

    it('shows the default moves of a project saved without mappings', () => {
        render(<Rig />);

        expect(row(/^Cutoff, \+5\.9 kHz, Exponential$/u)).toBeInTheDocument();
        chooseMacro('Space');
        expect(row(/^Reverb, \+35%, Linear$/u)).toBeInTheDocument();
    });
});

describe('MacroRig target changes', () => {
    it('adds the first continuous parameter with its defaults and chooses it', () => {
        const onMappingsChange = vi.fn();
        render(<Rig mappings={DEFAULT_PATCH.macroMappings} onMappingsChange={onMappingsChange} />);

        fireEvent.click(addKey());

        const [index, next] = onMappingsChange.mock.calls[0] as [number, FermenterMacroMapping[]];
        expect(index).toBe(0);
        expect(next[0]?.targets[1]).toEqual(OSC_LEVEL_TARGET);
        expect(row(/^Osc Level/u)).toHaveAttribute('aria-pressed', 'true');
    });

    it('stops adding at three targets', () => {
        const onMappingsChange = vi.fn();
        const targets = [OSC_LEVEL_TARGET, OSC_LEVEL_TARGET, OSC_LEVEL_TARGET];
        render(<Rig mappings={[{ targets }]} onMappingsChange={onMappingsChange} />);

        expect(addKey()).toHaveAttribute('aria-disabled', 'true');
        expect(addKey()).toHaveAccessibleDescription('A macro moves up to three targets.');
        fireEvent.click(addKey());
        expect(onMappingsChange).not.toHaveBeenCalled();
    });

    it('gives a new target the min, max, centre and curve of the parameter chosen', () => {
        const onMappingsChange = vi.fn();
        render(<Rig mappings={DEFAULT_PATCH.macroMappings} onMappingsChange={onMappingsChange} />);
        chooseMacro('Motion');
        const select = screen.getByRole('combobox', { name: 'Target 1' });
        select.focus();

        fireEvent.change(select, { target: { value: 'ampAttack' } });

        const [index, next] = onMappingsChange.mock.calls[0] as [number, FermenterMacroMapping[]];
        expect(index).toBe(1);
        expect(next[1]?.targets).toEqual([
            { target: 'ampAttack', center: 0.01, depth: 2.4995, min: 0.001, max: 5, curve: 'exponential' },
        ]);
        expect(screen.getByRole('combobox', { name: 'Target 1' })).toHaveFocus();
    });

    it('offers every continuous parameter and no stepped one', () => {
        render(<Rig />);
        const options = within(screen.getByRole('combobox', { name: 'Target 1' })).getAllByRole('option');

        expect(options.map((option) => option.getAttribute('value'))).toContain('oscFine');
        expect(options.map((option) => option.getAttribute('value'))).not.toContain('oscCoarse');
    });

    it('changes the curve of the chosen row only', () => {
        const onMappingsChange = vi.fn();
        render(<Rig mappings={DEFAULT_PATCH.macroMappings} onMappingsChange={onMappingsChange} />);
        chooseMacro('Dirt');
        fireEvent.click(row(/^Dist Mix/u));

        fireEvent.change(screen.getByRole('combobox', { name: 'Curve' }), { target: { value: 'exponential' } });

        const [, next] = onMappingsChange.mock.calls[0] as [number, FermenterMacroMapping[]];
        expect(next[3]?.targets.map((target) => target.curve)).toEqual(['linear', 'exponential']);
    });
});

describe('MacroRig removal', () => {
    const THREE: FermenterMacroMapping[] = [
        {
            targets: [
                { ...OSC_LEVEL_TARGET, target: 'oscLevel' },
                { ...OSC_LEVEL_TARGET, target: 'oscFine' },
                { ...OSC_LEVEL_TARGET, target: 'oscDrift' },
            ],
        },
    ];

    it('names its key after the chosen row, removes that row and focuses the nearest', () => {
        const onMappingsChange = vi.fn();
        render(<Rig mappings={THREE} onMappingsChange={onMappingsChange} />);
        fireEvent.click(row(/^Fine/u));

        fireEvent.click(screen.getByRole('button', { name: 'Remove Fine' }));

        const [, next] = onMappingsChange.mock.calls[0] as [number, FermenterMacroMapping[]];
        expect(next[0]?.targets.map((target) => target.target)).toEqual(['oscLevel', 'oscDrift']);
        expect(row(/^Drift/u)).toHaveAttribute('aria-pressed', 'true');
        expect(row(/^Drift/u)).toHaveFocus();
    });

    it.each(['Delete', 'Backspace'])('removes a row with %s and focuses the row before the last', (key) => {
        render(<Rig mappings={THREE} />);
        const drift = row(/^Drift/u);
        fireEvent.click(drift);

        fireEvent.keyDown(drift, { key });

        expect(screen.queryByRole('button', { name: /^Drift/u })).toBeNull();
        expect(row(/^Fine/u)).toHaveAttribute('aria-pressed', 'true');
        expect(row(/^Fine/u)).toHaveFocus();
    });

    it('leaves one line, no fields, a dead remove key and focus on Add after the last row', () => {
        render(<Rig mappings={[{ targets: [OSC_LEVEL_TARGET] }]} />);

        fireEvent.keyDown(row(/^Osc Level/u), { key: 'Delete' });

        expect(screen.getByText('No targets yet.')).toBeInTheDocument();
        expect(screen.queryByRole('textbox')).toBeNull();
        const removeKey = screen.getByRole('button', { name: 'Remove target' });
        expect(removeKey).toHaveAttribute('aria-disabled', 'true');
        expect(removeKey).toHaveAccessibleDescription('This macro has no target to remove.');
        expect(addKey()).not.toHaveAttribute('aria-disabled');
        expect(addKey()).toHaveFocus();
    });
});

describe('MacroRig fields', () => {
    it('shows the chosen row in the row’s unit', () => {
        render(<Rig />);

        expect(['Center', 'Depth', 'Min', 'Max'].map((name) => field(name).value)).toEqual([
            '6090',
            '+5910 Hz',
            '180',
            '12000',
        ]);
    });

    it.each([
        ['Center', '8000', { center: 8000 }],
        ['Depth', '+4 kHz', { depth: 4000 }],
        ['Min', '200', { min: 200 }],
        ['Max', '16000', { max: 16000 }],
    ])('writes %s as the raw value', (name, text, written) => {
        const onMappingsChange = vi.fn();
        render(<Rig onMappingsChange={onMappingsChange} />);

        type(name, text);

        const [index, next] = onMappingsChange.mock.calls[0] as [number, FermenterMacroMapping[]];
        expect(index).toBe(0);
        expect(next[0]?.targets[0]).toEqual({ ...DEFAULT_PATCH.macroMappings?.[0]?.targets[0], ...written });
    });

    const WARP_ONLY: FermenterMacroMapping[] = [{ targets: [{ ...OSC_LEVEL_TARGET, target: 'warpAmount' }] }];

    it('reads a number replaced on its own in the Hz depth as that many Hz', () => {
        const onMappingsChange = vi.fn();
        render(<Rig onMappingsChange={onMappingsChange} />);

        type('Depth', field('Depth').value.replace(/[\d.]+/u, '6'));

        const [, next] = onMappingsChange.mock.calls[0] as [number, FermenterMacroMapping[]];
        expect(next[0]?.targets[0]?.depth).toBe(6);
        expect(field('Depth')).toHaveValue('+6 Hz');
    });

    it('writes a percentage as its fraction on Enter', () => {
        const onMappingsChange = vi.fn();
        render(<Rig mappings={WARP_ONLY} onMappingsChange={onMappingsChange} />);

        fireEvent.change(field('Depth'), { target: { value: '+34%' } });
        fireEvent.keyDown(field('Depth'), { key: 'Enter' });

        const [, next] = onMappingsChange.mock.calls[0] as [number, FermenterMacroMapping[]];
        expect(next[0]?.targets[0]?.depth).toBe(0.34);
        expect(field('Depth')).toHaveValue('+34%');
    });

    it('steps by one shown unit with the arrow keys', () => {
        const onMappingsChange = vi.fn();
        render(<Rig mappings={WARP_ONLY} onMappingsChange={onMappingsChange} />);

        fireEvent.keyDown(field('Center'), { key: 'ArrowDown' });

        const [, next] = onMappingsChange.mock.calls[0] as [number, FermenterMacroMapping[]];
        expect(next[0]?.targets[0]?.center).toBe(0.79);
    });

    it('writes nothing for an untouched or unreadable field and restores the value', () => {
        const onMappingsChange = vi.fn();
        render(<Rig onMappingsChange={onMappingsChange} />);

        fireEvent.focus(field('Depth'));
        fireEvent.blur(field('Depth'));
        type('Max', '1');
        type('Max', '12000');
        onMappingsChange.mockClear();
        fireEvent.change(field('Center'), { target: { value: '1' } });
        fireEvent.change(field('Center'), { target: { value: '6090' } });
        fireEvent.blur(field('Center'));
        type('Center', '');
        type('Min', 'abc');

        expect(onMappingsChange).not.toHaveBeenCalled();
        expect(field('Center')).toHaveValue('6090');
        expect(field('Min')).toHaveValue('180');
    });

    it('drops a half typed value on Escape without closing the window', () => {
        const onMappingsChange = vi.fn();
        render(<Rig onMappingsChange={onMappingsChange} />);

        fireEvent.change(field('Center'), { target: { value: '70' } });
        const unclaimed = fireEvent.keyDown(field('Center'), { key: 'Escape' });
        fireEvent.blur(field('Center'));

        expect(unclaimed).toBe(false);
        expect(field('Center')).toHaveValue('6090');
        expect(onMappingsChange).not.toHaveBeenCalled();
        expect(fireEvent.keyDown(field('Center'), { key: 'Escape' })).toBe(true);
    });
});
