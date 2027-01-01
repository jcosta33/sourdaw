import { useState, type ComponentProps, type ReactElement } from 'react';

import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { FERMENTER_PARAMS } from '../../../models/FermenterParams';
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

const MACROS = [0.1, 0.64, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8];

/** The rig with the chosen macro held for it, as the panel holds it. */
function ChoosingRig(props: Omit<ComponentProps<typeof MacroRig>, 'chosenMacro' | 'onChooseMacro'>): ReactElement {
    const [chosenMacro, setChosenMacro] = useState(0);

    return <MacroRig {...props} chosenMacro={chosenMacro} onChooseMacro={setChosenMacro} />;
}

/** The rig as the panel holds it: a mappings change comes back as the next mappings. */
function Rig({
    macros = MACROS,
    mappings,
    onMacroChange = vi.fn(),
    onMappingsChange = vi.fn(),
}: RigSpies & { macros?: number[]; mappings?: FermenterMacroMapping[] }): ReactElement {
    const [current, setCurrent] = useState(mappings);

    return (
        <ChoosingRig
            macros={macros}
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

/** The targets of the first macro in the last write. */
function writtenTargets(spy: ReturnType<typeof vi.fn>) {
    const mappings = spy.mock.lastCall?.[1] as FermenterMacroMapping[] | undefined;
    const targets = mappings?.[0]?.targets;
    if (!targets) {
        throw new Error('No mapping was written');
    }
    return targets;
}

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
        expect(screen.getAllByRole('slider').map((element) => element.getAttribute('aria-valuetext'))).toEqual([
            '10%',
            '64%',
            '30%',
            '40%',
            '50%',
            '60%',
            '70%',
            '80%',
        ]);
    });

    it('prints and speaks nothing as 0%, and prints a value between whole percents rounded', () => {
        render(<Rig macros={[0, 0.666]} />);

        expect(knob('Brightness')).toHaveAttribute('aria-valuetext', '0%');
        expect(screen.getByText('0%')).toBeInTheDocument();
        expect(knob('Motion')).toHaveAttribute('aria-valuetext', '66.6%');
        expect(screen.getByText('67%')).toBeInTheDocument();
    });

    it('turns from nothing to full in hundredths and returns to the middle on a double click', () => {
        const onMacroChange = vi.fn();
        render(<Rig onMacroChange={onMacroChange} />);
        const punch = knob('Punch');
        expect(punch).toHaveAttribute('aria-valuemin', '0');
        expect(punch).toHaveAttribute('aria-valuemax', '1');

        fireEvent.keyDown(punch, { key: 'End' });
        fireEvent.keyUp(punch, { key: 'End' });
        fireEvent.keyDown(punch, { key: 'Home' });
        fireEvent.keyUp(punch, { key: 'Home' });
        fireEvent.doubleClick(punch);

        expect(onMacroChange.mock.calls).toEqual([
            [5, 1],
            [5, 1],
            [5, 0],
            [5, 0],
            [5, 0.5],
        ]);
    });

    it('keeps the chosen row when the chosen macro’s name is pressed again', () => {
        render(<Rig mappings={DEFAULT_PATCH.macroMappings} />);
        chooseMacro('Dirt');
        fireEvent.click(row(/^Dist Mix/u));

        chooseMacro('Dirt');

        expect(row(/^Dist Mix/u)).toHaveAttribute('aria-pressed', 'true');
    });

    it('has exactly one chosen macro and one chosen row, for the first and the last macro', () => {
        render(<Rig mappings={DEFAULT_PATCH.macroMappings} />);
        const pressed = () =>
            screen.getAllByRole('button', { pressed: true }).map((element) => element.getAttribute('aria-label'));

        expect(pressed()).toHaveLength(2);
        chooseMacro('Character');

        expect(pressed()).toHaveLength(2);
        expect(macroName('Character')).toHaveAttribute('aria-pressed', 'true');
        expect(heading('Character moves')).toBeInTheDocument();
    });

    it('writes an edit of the last macro at the last macro and keeps all eight', () => {
        const onMappingsChange = vi.fn();
        render(<Rig mappings={DEFAULT_PATCH.macroMappings} onMappingsChange={onMappingsChange} />);
        chooseMacro('Character');

        fireEvent.click(addKey());

        const [index, next] = onMappingsChange.mock.calls[0] as [number, FermenterMacroMapping[]];
        expect(index).toBe(7);
        expect(next).toHaveLength(8);
        expect(next[7]?.targets).toHaveLength((DEFAULT_PATCH.macroMappings?.[7]?.targets.length ?? 0) + 1);
        expect(next.slice(0, 7)).toEqual(DEFAULT_PATCH.macroMappings?.slice(0, 7));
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
        expect(addKey()).toHaveAccessibleDescription('You can add up to three targets.');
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
        const options = within(screen.getByRole('combobox', { name: 'Target 1' })).getAllByRole<HTMLOptionElement>(
            'option'
        );

        expect(options.map((option) => [option.value, option.textContent])).toEqual(
            FERMENTER_PARAMS.filter((param) => param.step === undefined).map((param) => [param.id, param.label])
        );
        expect(options[0]?.value).toBe('oscLevel');
        expect(options.at(-1)?.value).toBe('masterGain');
    });

    it('gives a parameter whose default is nothing a centre of nothing', () => {
        const onMappingsChange = vi.fn();
        render(<Rig onMappingsChange={onMappingsChange} />);

        fireEvent.change(screen.getByRole('combobox', { name: 'Target 1' }), { target: { value: 'noiseLevel' } });

        const [, next] = onMappingsChange.mock.calls[0] as [number, FermenterMacroMapping[]];
        expect(next[0]?.targets[0]).toEqual({
            target: 'noiseLevel',
            center: 0,
            depth: 0.5,
            min: 0,
            max: 1,
            curve: 'linear',
        });
    });

    it('adds a third target from two, with a live key that has no reason, and keeps focus on it', () => {
        const onMappingsChange = vi.fn();
        const targets = [OSC_LEVEL_TARGET, OSC_LEVEL_TARGET];
        render(<Rig mappings={[{ targets }]} onMappingsChange={onMappingsChange} />);
        expect(addKey()).not.toHaveAttribute('aria-disabled');
        expect(addKey()).not.toHaveAccessibleDescription();
        addKey().focus();

        fireEvent.click(addKey());

        const [, next] = onMappingsChange.mock.calls[0] as [number, FermenterMacroMapping[]];
        expect(next[0]?.targets).toHaveLength(3);
        expect(screen.getByRole('combobox', { name: 'Target 3' })).toBeInTheDocument();
        expect(addKey()).toHaveFocus();
        expect(addKey()).toHaveAttribute('aria-disabled', 'true');
    });

    it('keeps a key that is off in the tab order', () => {
        const targets = [OSC_LEVEL_TARGET, OSC_LEVEL_TARGET, OSC_LEVEL_TARGET];
        render(<Rig mappings={[{ targets }, { targets: [] }]} />);
        expect(addKey().tabIndex).toBe(0);

        chooseMacro('Motion');

        expect(screen.getByRole('button', { name: 'Remove target' }).tabIndex).toBe(0);
    });

    it('writes nothing when the remove key is pressed with no target', () => {
        const onMappingsChange = vi.fn();
        render(<Rig mappings={[{ targets: [] }]} onMappingsChange={onMappingsChange} />);

        fireEvent.click(screen.getByRole('button', { name: 'Remove target' }));

        expect(onMappingsChange).not.toHaveBeenCalled();
    });

    it('gives a live remove key no reason', () => {
        render(<Rig mappings={DEFAULT_PATCH.macroMappings} />);
        const removeKey = screen.getByRole('button', { name: 'Remove Cutoff' });

        expect(removeKey).not.toHaveAttribute('aria-disabled');
        expect(removeKey).not.toHaveAccessibleDescription();
    });

    it('returns a curve from exponential to linear', () => {
        const onMappingsChange = vi.fn();
        render(<Rig onMappingsChange={onMappingsChange} />);

        fireEvent.change(screen.getByRole('combobox', { name: 'Curve' }), { target: { value: 'linear' } });

        const [, next] = onMappingsChange.mock.calls[0] as [number, FermenterMacroMapping[]];
        expect(next[0]?.targets[0]?.curve).toBe('linear');
    });

    it('keeps a linear curve when selecting any non-exponential value', () => {
        const onMappingsChange = vi.fn();
        render(<Rig mappings={DEFAULT_PATCH.macroMappings} onMappingsChange={onMappingsChange} />);
        chooseMacro('Motion');

        fireEvent.change(screen.getByRole('combobox', { name: 'Curve' }), { target: { value: 'bogus' } });

        const [, next] = onMappingsChange.mock.calls[0] as [number, FermenterMacroMapping[]];
        expect(next[1]?.targets[0]?.curve).toBe('linear');
    });

    it('writes every edit of the third row to the third target', () => {
        const onMappingsChange = vi.fn();
        const targets = ['oscLevel', 'oscFine', 'oscDrift'] as const;
        const three = [{ targets: targets.map((target) => ({ ...OSC_LEVEL_TARGET, target })) }];
        render(<Rig mappings={three} onMappingsChange={onMappingsChange} />);
        fireEvent.click(row(/^Drift/u));
        const written = () => writtenTargets(onMappingsChange);

        // Drift is typed in percent.
        type('Max', '40');
        expect(written()[2]?.max).toBe(0.4);
        fireEvent.change(screen.getByRole('combobox', { name: 'Curve' }), { target: { value: 'exponential' } });
        expect(written()[2]).toEqual({ ...OSC_LEVEL_TARGET, target: 'oscDrift', max: 0.4, curve: 'exponential' });
        fireEvent.change(screen.getByRole('combobox', { name: 'Target 3' }), { target: { value: 'pulseWidth' } });

        expect(written().map((target) => target.target)).toEqual(['oscLevel', 'oscFine', 'pulseWidth']);
        expect(written().slice(0, 2)).toEqual(three[0]?.targets.slice(0, 2));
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

    const rowButtons = () => within(screen.getByRole('list')).getAllByRole('button');

    it.each(['Delete', 'Backspace'])('claims %s on a row, so it does not also delete in the song', (key) => {
        render(<Rig mappings={THREE} />);

        expect(fireEvent.keyDown(row(/^Fine/u), { key })).toBe(false);
    });

    it.each(['Delete', 'Backspace'])('removes the chosen row with %s from its two lists', (key) => {
        render(<Rig mappings={THREE} />);

        expect(fireEvent.keyDown(screen.getByRole('combobox', { name: 'Target 1' }), { key })).toBe(false);
        expect(rowButtons()).toHaveLength(2);
        expect(fireEvent.keyDown(screen.getByRole('combobox', { name: 'Curve' }), { key })).toBe(false);
        expect(rowButtons()).toHaveLength(1);
    });

    it.each(['Enter', ' ', 'Tab', 'ArrowDown', 'd'])('leaves the rows and the key press alone on "%s"', (key) => {
        render(<Rig mappings={THREE} />);

        expect(fireEvent.keyDown(row(/^Fine/u), { key })).toBe(true);
        expect(rowButtons()).toHaveLength(3);
    });

    it('removes the first row and chooses and focuses the one that takes its place', () => {
        render(<Rig mappings={THREE} />);

        fireEvent.keyDown(row(/^Osc Level/u), { key: 'Delete' });

        expect(rowButtons()).toHaveLength(2);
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

        const unclaimed = fireEvent.keyDown(field('Center'), { key: 'ArrowDown' });

        expect(unclaimed).toBe(false);
        const [, next] = onMappingsChange.mock.calls[0] as [number, FermenterMacroMapping[]];
        expect(next[0]?.targets[0]?.center).toBe(0.79);
    });

    it('steps from the saved value when what was typed is not a number', () => {
        const onMappingsChange = vi.fn();
        render(<Rig mappings={WARP_ONLY} onMappingsChange={onMappingsChange} />);

        fireEvent.change(field('Center'), { target: { value: 'abc' } });
        fireEvent.keyDown(field('Center'), { key: 'ArrowUp' });

        const [, next] = onMappingsChange.mock.calls[0] as [number, FermenterMacroMapping[]];
        expect(next[0]?.targets[0]?.center).toBe(0.81);
        expect(field('Center')).toHaveValue('81');
    });

    it.each(
        (['ArrowUp', 'ArrowDown'] as const).flatMap((key) =>
            (['shiftKey', 'metaKey', 'ctrlKey', 'altKey'] as const).map((modifier) => [modifier, key] as const)
        )
    )('leaves %s with %s to the text field', (modifier, key) => {
        const onMappingsChange = vi.fn();
        render(<Rig mappings={WARP_ONLY} onMappingsChange={onMappingsChange} />);
        fireEvent.change(field('Center'), { target: { value: '30' } });

        const unclaimed = fireEvent.keyDown(field('Center'), { key, [modifier]: true });

        expect(unclaimed).toBe(true);
        expect(onMappingsChange).not.toHaveBeenCalled();
        expect(field('Center')).toHaveValue('30');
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

    it('steps up with the arrow up key, from what has been typed', () => {
        const onMappingsChange = vi.fn();
        render(<Rig mappings={WARP_ONLY} onMappingsChange={onMappingsChange} />);

        fireEvent.change(field('Center'), { target: { value: '30' } });
        const unclaimed = fireEvent.keyDown(field('Center'), { key: 'ArrowUp' });

        expect(unclaimed).toBe(false);
        expect(onMappingsChange).toHaveBeenCalledOnce();
        expect(field('Center')).toHaveValue('31');
    });

    it('leaves Enter, the arrows and Escape to a text composition', () => {
        const onMappingsChange = vi.fn();
        render(<Rig onMappingsChange={onMappingsChange} />);

        expect(field('Center')).not.toHaveValue('777');
        fireEvent.change(field('Center'), { target: { value: '777' } });
        for (const key of ['Enter', 'ArrowUp', 'ArrowDown', 'Escape']) {
            fireEvent.keyDown(field('Center'), { key, isComposing: true });
        }

        expect(onMappingsChange).not.toHaveBeenCalled();
        expect(field('Center')).toHaveValue('777');
    });

    it('drops a draft when the value under it changes from elsewhere', () => {
        const onMappingsChange = vi.fn();
        const rig = (center: number) => (
            <ChoosingRig
                macros={MACROS}
                mappings={[{ targets: [{ ...OSC_LEVEL_TARGET, center }] }]}
                onMacroChange={vi.fn()}
                onMappingsChange={onMappingsChange}
            />
        );
        const { rerender } = render(rig(0.8));
        fireEvent.change(field('Center'), { target: { value: '7' } });

        rerender(rig(0.2));
        fireEvent.blur(field('Center'));

        expect(field('Center')).toHaveValue('20');
        expect(onMappingsChange).not.toHaveBeenCalled();
    });

    it('keeps a value typed past the parameter’s range as typed, as the previous editor did', () => {
        const onMappingsChange = vi.fn();
        render(<Rig mappings={WARP_ONLY} onMappingsChange={onMappingsChange} />);

        type('Max', '150');

        const [, next] = onMappingsChange.mock.calls[0] as [number, FermenterMacroMapping[]];
        expect(next[0]?.targets[0]?.max).toBe(1.5);
    });

    it('keeps an Escape that drops a draft from the window, and lets the next one through', () => {
        const heard = vi.fn();
        document.addEventListener('keydown', heard);
        onTestFinished(() => document.removeEventListener('keydown', heard));
        render(<Rig />);

        fireEvent.change(field('Center'), { target: { value: '70' } });
        fireEvent.keyDown(field('Center'), { key: 'Escape' });
        expect(heard).not.toHaveBeenCalled();
        fireEvent.keyDown(field('Center'), { key: 'Escape' });

        expect(heard).toHaveBeenCalledOnce();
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

describe('what a macro knob says as it turns', () => {
    const Turning = ({ start }: { start: number }): ReactElement => {
        const [value, setValue] = useState(start);
        return <Rig macros={[value]} onMacroChange={(_, next) => setValue(next)} />;
    };
    const spoken = () => knob('Brightness').getAttribute('aria-valuetext');

    it.each([
        [0, 'ArrowUp', false, '0%', '1%'],
        [0, 'ArrowUp', true, '0%', '0.1%'],
        [0.07, 'ArrowUp', false, '7%', '8%'],
        [0.07, 'ArrowUp', true, '7%', '7.1%'],
        [0.643, 'ArrowUp', false, '64.3%', '65%'],
        [0.643, 'ArrowUp', true, '64.3%', '64.4%'],
        [0.643, 'ArrowDown', true, '64.3%', '64.2%'],
        [1, 'ArrowDown', false, '100%', '99%'],
        [1, 'ArrowDown', true, '100%', '99.9%'],
    ])('from %d with %s, Shift %s, goes from %s to %s', (start, key, shiftKey, before, after) => {
        render(<Turning start={start} />);
        expect(spoken()).toBe(before);

        fireEvent.keyDown(knob('Brightness'), { key, shiftKey });

        expect(spoken()).toBe(after);
    });

    it('prints a whole percent under the knob for a value between two', () => {
        render(<Rig macros={[0.643]} />);

        expect(screen.getByText('64%')).toBeInTheDocument();
        expect(screen.queryByText('64.3%')).not.toBeInTheDocument();
    });
});

describe('a saved macro with any number of targets', () => {
    const PARAMS = ['oscLevel', 'oscFine', 'oscDrift', 'pulseWidth', 'noiseLevel'] as const;
    const mappingsOf = (count: number): FermenterMacroMapping[] => [
        { targets: PARAMS.slice(0, count).map((target) => ({ ...OSC_LEVEL_TARGET, target })) },
    ];
    const listed = () => screen.queryAllByRole('listitem').length;
    const written = (spy: ReturnType<typeof vi.fn>) => writtenTargets(spy).map((target) => target.target);

    it.each([3, 4, 5])('lists all %d and adds no more from three on', (count) => {
        render(<Rig mappings={mappingsOf(count)} />);

        expect(listed()).toBe(count);
        expect(addKey()).toHaveAttribute('aria-disabled', 'true');
        expect(addKey()).toHaveAccessibleDescription('You can add up to three targets.');
    });

    it.each([0])('lists all %d and can still add one below three', (count) => {
        render(<Rig mappings={mappingsOf(count)} />);

        expect(listed()).toBe(count);
        expect(addKey()).not.toHaveAttribute('aria-disabled');
    });

    it.each([4, 5])('chooses, edits and removes the last of %d', (count) => {
        const onMappingsChange = vi.fn();
        render(<Rig mappings={mappingsOf(count)} onMappingsChange={onMappingsChange} />);
        const lastRow = () => within(screen.getAllByRole('listitem')[count - 1]!).getByRole('button');

        fireEvent.click(lastRow());
        expect(lastRow()).toHaveAttribute('aria-pressed', 'true');
        type('Max', '90');
        expect(writtenTargets(onMappingsChange)[count - 1]?.max).toBe(0.9);
        fireEvent.change(screen.getByRole('combobox', { name: `Target ${count}` }), { target: { value: 'oscOctave' } });
        fireEvent.keyDown(lastRow(), { key: 'Delete' });

        expect(written(onMappingsChange)).toEqual(PARAMS.slice(0, count - 1));
        expect(listed()).toBe(count - 1);
        expect(screen.getByRole('combobox', { name: `Target ${count - 1}` })).toBeInTheDocument();
        expect(document.activeElement).toHaveAttribute('aria-pressed', 'true');
    });
});

describe('a Delete that should not remove', () => {
    const MAPPINGS: FermenterMacroMapping[] = [{ targets: [OSC_LEVEL_TARGET, OSC_LEVEL_TARGET] }];
    const PRESSES = [
        ['held down', { repeat: true }],
        ['with Cmd', { metaKey: true }],
        ['with Ctrl', { ctrlKey: true }],
        ['with Alt', { altKey: true }],
        ['with Shift', { shiftKey: true }],
    ] as const;

    it.each(PRESSES)('removes nothing %s, and still claims the key', (_, press) => {
        const onMappingsChange = vi.fn();
        render(<Rig mappings={MAPPINGS} onMappingsChange={onMappingsChange} />);
        const targets = [
            within(screen.getAllByRole('listitem')[0]!).getByRole('button'),
            screen.getByRole('combobox', { name: 'Target 1' }),
            screen.getByRole('combobox', { name: 'Curve' }),
        ];

        for (const element of targets) {
            for (const key of ['Delete', 'Backspace']) {
                expect(fireEvent.keyDown(element, { key, ...press }), key).toBe(false);
            }
        }

        expect(onMappingsChange).not.toHaveBeenCalled();
    });
});

describe('a Delete on a row and the rest of the app', () => {
    const MAPPINGS: FermenterMacroMapping[] = [{ targets: [OSC_LEVEL_TARGET, OSC_LEVEL_TARGET] }];

    function listenOnWindow() {
        const heard = vi.fn();
        const listener = (event: KeyboardEvent) => heard(event.key);
        window.addEventListener('keydown', listener);
        onTestFinished(() => window.removeEventListener('keydown', listener));
        return heard;
    }

    it.each([
        ['a press', {}],
        ['a held key', { repeat: true }],
        ['a modified press', { metaKey: true }],
    ])('keeps %s of Delete and Backspace from a window listener', (_, press) => {
        const heard = listenOnWindow();
        render(<Rig mappings={MAPPINGS} />);
        const rowButton = () => within(screen.getAllByRole('listitem')[0]!).getByRole('button');

        for (const key of ['Delete', 'Backspace']) {
            fireEvent.keyDown(screen.getByRole('combobox', { name: 'Curve' }), { key, ...press, repeat: true });
            fireEvent.keyDown(screen.getByRole('combobox', { name: 'Target 1' }), { key, ...press, repeat: true });
            fireEvent.keyDown(rowButton(), { key, ...press });
        }

        expect(heard).not.toHaveBeenCalled();
    });

    it('lets other keys on a row through', () => {
        const heard = listenOnWindow();
        render(<Rig mappings={MAPPINGS} />);

        fireEvent.keyDown(screen.getByRole('combobox', { name: 'Curve' }), { key: 'z', metaKey: true });

        expect(heard).toHaveBeenCalledWith('z');
    });
});

describe('a held Enter on the target keys', () => {
    const trashKey = () => screen.getByRole('button', { name: /^Remove / });

    it.each([
        ['the trash key', trashKey],
        ['Add target', addKey],
    ])('presses %s once', (_, key) => {
        render(<Rig mappings={[{ targets: [OSC_LEVEL_TARGET, OSC_LEVEL_TARGET] }]} />);

        expect(fireEvent.keyDown(key(), { key: 'Enter' })).toBe(true);
        expect(fireEvent.keyDown(key(), { key: 'Enter', repeat: true })).toBe(false);
    });
});

describe('the unit of a bare field', () => {
    it.each([
        ['filterCutoff', 'Hz'],
        ['warpAmount', 'percent'],
        ['unisonDetune', 'cents'],
        ['compThreshold', 'decibels'],
        ['ampAttack', 'seconds'],
        ['grainSize', 'milliseconds'],
        ['grainPitchVar', 'semitones'],
        ['compRatio', 'to 1'],
    ] as const)('is read with Center, Min and Max of %s as "%s"', (target, unit) => {
        render(<Rig mappings={[{ targets: [{ ...OSC_LEVEL_TARGET, target }] }]} />);

        for (const name of ['Center', 'Min', 'Max']) {
            expect(field(name)).toHaveAccessibleDescription(unit);
            expect(field(name).value).toMatch(/^−?[\d.]+$/u);
        }
        expect(field('Depth')).not.toHaveAccessibleDescription();
    });

    it('is not described where the target has none', () => {
        render(<Rig mappings={[{ targets: [{ ...OSC_LEVEL_TARGET, target: 'distDrive' }] }]} />);

        for (const name of ['Center', 'Depth', 'Min', 'Max']) {
            expect(field(name)).not.toHaveAccessibleDescription();
        }
    });
});

describe('a typed value hidden by an outside change', () => {
    it('stays gone when the old value returns', () => {
        const onMappingsChange = vi.fn();
        const rig = (center: number) => (
            <ChoosingRig
                macros={MACROS}
                mappings={[{ targets: [{ ...OSC_LEVEL_TARGET, center }] }]}
                onMacroChange={vi.fn()}
                onMappingsChange={onMappingsChange}
            />
        );
        const { rerender } = render(rig(0.8));
        fireEvent.change(field('Center'), { target: { value: '7' } });

        rerender(rig(0.2));
        rerender(rig(0.8));

        expect(field('Center')).toHaveValue('80');
        fireEvent.blur(field('Center'));
        expect(onMappingsChange).not.toHaveBeenCalled();
    });
});

describe('which row an action reaches', () => {
    const targetsOf = (...params: FermenterMacroTarget['target'][]): FermenterMacroMapping[] => [
        { targets: params.map((target) => ({ ...OSC_LEVEL_TARGET, target })) },
    ];

    it('removes the row the Delete was pressed on, not the chosen one', () => {
        const onMappingsChange = vi.fn();
        render(<Rig mappings={targetsOf('oscLevel', 'oscFine', 'oscDrift')} onMappingsChange={onMappingsChange} />);
        fireEvent.click(row(/^Drift/u));

        fireEvent.keyDown(row(/^Osc Level/u), { key: 'Delete' });

        const [, next] = onMappingsChange.mock.calls[0] as [number, FermenterMacroMapping[]];
        expect(next[0]?.targets.map((target) => target.target)).toEqual(['oscFine', 'oscDrift']);
    });

    it('chooses the one row left when the list shrinks under the chosen one from elsewhere', () => {
        const rig = (mappings: FermenterMacroMapping[]) => (
            <ChoosingRig macros={MACROS} mappings={mappings} onMacroChange={vi.fn()} onMappingsChange={vi.fn()} />
        );
        const { rerender } = render(rig(targetsOf('oscLevel', 'oscFine', 'oscDrift')));
        fireEvent.click(row(/^Drift/u));

        rerender(rig(targetsOf('oscLevel')));

        expect(screen.getAllByRole('listitem')).toHaveLength(1);
        expect(row(/^Osc Level/u)).toHaveAttribute('aria-pressed', 'true');
        expect(field('Center')).toHaveValue('80');
    });
});

describe('what marks the column’s state', () => {
    const TWO: FermenterMacroMapping[] = [{ targets: [OSC_LEVEL_TARGET, OSC_LEVEL_TARGET] }];
    const tile = (name: string) => macroName(name).closest('[data-macro-unit]');

    it('fills and marks the chosen row only', () => {
        render(<Rig mappings={TWO} />);
        const [first, second] = screen.getAllByRole('listitem');

        expect(first).toHaveClass('daw-forced-on', 'bg-choice-fill');
        expect(second).not.toHaveClass('daw-forced-on');
        expect(second).not.toHaveClass('bg-choice-fill');
    });

    it('keeps the rows 1px free of the display’s edge', () => {
        render(<Rig />);

        expect(screen.getByRole('list').parentElement).toHaveClass('daw-screen', 'px-px', 'pt-px');
    });

    it('gives the display the edge a display has under forced colours', () => {
        render(<Rig />);

        expect(screen.getByRole('list').parentElement).toHaveClass(...FORCED_EDGE_CLASS_NAME.split(' '));
    });

    it('fills and marks the chosen macro only', () => {
        render(<Rig />);

        expect(tile('Brightness')).toHaveClass('daw-forced-on', 'bg-choice-fill');
        expect(tile('Motion')).not.toHaveClass('daw-forced-on');
        expect(tile('Motion')).not.toHaveClass('bg-choice-fill');
    });

    it('rings a focused select', () => {
        render(<Rig mappings={TWO} />);

        for (const name of ['Target 1', 'Curve']) {
            expect(screen.getByRole('combobox', { name })).toHaveClass(
                'focus-visible:ring-1',
                'focus-visible:ring-ring'
            );
        }
    });

    it('outlines a focused row and its selects inside themselves under forced colours', () => {
        render(<Rig mappings={TWO} />);
        const [first, second] = screen.getAllByRole('listitem');
        if (!first || !second) {
            throw new Error('The display does not hold two rows');
        }

        const controls = [
            within(first).getByRole('button'),
            within(second).getByRole('button'),
            screen.getByRole('combobox', { name: 'Target 1' }),
            screen.getByRole('combobox', { name: 'Curve' }),
        ];
        for (const control of controls) {
            // The first is the outline forced colours paint; the second keeps it off the display's clipped edge.
            expect(control).toHaveClass(
                'focus-visible:outline-hidden',
                'forced-colors:focus-visible:-outline-offset-2'
            );
        }
    });

    it('dims the trash key’s icon only while it has nothing to remove', () => {
        render(<Rig mappings={[{ targets: [OSC_LEVEL_TARGET] }]} />);
        const icon = () => screen.getByRole('button', { name: /^Remove / }).querySelector('svg');
        expect(icon()).not.toHaveClass('opacity-50');

        fireEvent.click(screen.getByRole('button', { name: 'Remove Osc Level' }));

        expect(icon()).toHaveClass('opacity-50');
    });

    it('keeps the row’s amount, which its button already says, from being read again', () => {
        render(<Rig />);
        const button = row(/^Cutoff, /u);

        expect(button).toHaveAccessibleName(/, \+5\.9 kHz, /u);
        expect(screen.getByText('+5.9 kHz')).toHaveAttribute('aria-hidden', 'true');
    });
});
