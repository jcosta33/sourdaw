import { fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { getChoice, openCardByKeyboard, renderStepGrid } from '../../../__tests__/renderStepGrid';
import { type Step } from '../../../models/ToasterKit';

type Writes = ReturnType<typeof renderStepGrid>['writes'];

type SettingCase = {
    group: string;
    choice: string;
    write: keyof Writes;
    value: number | string | null;
    /** A step on which this choice is not the chosen one. */
    step: Partial<Step>;
};

const ROW_CASES: SettingCase[] = [
    ...(
        [
            ['None', 0],
            ['2×', 1],
            ['3×', 2],
            ['4×', 3],
            ['8×', 7],
        ] as const
    ).map(([choice, value]) => ({
        group: 'Repeat 6×',
        choice,
        value,
        write: 'onSetRetrigger' as const,
        step: { retriggerCount: 5 },
    })),
    ...(
        [
            ['Always', 'always', 'fill'],
            ['Fill', 'fill', 'always'],
            ['Not fill', 'not-fill', 'always'],
            ['First', 'first', 'always'],
            ['Not first', 'not-first', 'always'],
        ] as const
    ).map(([choice, value, condition]) => ({
        group: 'Plays',
        choice,
        value,
        write: 'onSetCondition' as const,
        step: { condition },
    })),
    ...(
        [
            ['100%', 1],
            ['75%', 0.75],
            ['50%', 0.5],
            ['25%', 0.25],
            ['10%', 0.1],
        ] as const
    ).map(([choice, value]) => ({
        group: 'Chance 60%',
        choice,
        value,
        write: 'onSetProbability' as const,
        step: { probability: 0.6 },
    })),
    ...(
        [
            ['-25%', -0.25],
            ['-10%', -0.1],
            ['On beat', 0],
            ['+10%', 0.1],
            ['+25%', 0.25],
        ] as const
    ).map(([choice, value]) => ({
        group: 'Timing +5%',
        choice,
        value,
        write: 'onSetMicroTiming' as const,
        step: { microTiming: 0.05 },
    })),
];

const BASE_ENGINES = [
    ['Kick 808', 'kick-808'],
    ['Snare 808', 'snare-808'],
    ['Clap', 'clap'],
    ['Closed hat', 'hihat-closed'],
    ['Open hat', 'hihat-open'],
    ['Rimshot', 'rimshot'],
    ['Cowbell', 'cowbell'],
    ['Clave', 'clave'],
    ['Tom 808', 'tom-808-low'],
    ['Kick 909', 'kick-909'],
    ['Clap 909', 'clap-909'],
    ['Hat 909', 'hihat-909'],
    ['FM perc', 'fm-perc'],
    ['FM kick', 'fm-kick'],
] as const;

const MODAL_ENGINES = [
    ['Tabla', 'modal-tabla'],
    ['Bongo', 'modal-bongo'],
    ['Woodblock', 'modal-woodblock'],
    ['Metal', 'modal-metal'],
] as const;

function choiceNames(group: string): string[] {
    const row = screen.getByRole('group', { name: group });
    return within(row)
        .getAllByRole('menuitemradio')
        .map((item) => item.textContent);
}

function chosenNames(group: string): string[] {
    const row = screen.getByRole('group', { name: group });
    return within(row)
        .queryAllByRole('menuitemradio', { checked: true })
        .map((item) => item.textContent);
}

function writtenOnly(writes: Writes, name: keyof Writes): unknown[][] {
    const others = Object.entries(writes).filter(([other]) => other !== name);
    for (const [, spy] of others) {
        expect(spy).not.toHaveBeenCalled();
    }
    return writes[name].mock.calls;
}

describe('StepSettingsCard', () => {
    it('names the pad and step and lays the settings out as labelled groups of choices', () => {
        const { cell } = renderStepGrid();
        const card = openCardByKeyboard(cell);

        expect(within(card).getByText('Kick')).toBeInTheDocument();
        expect(within(card).getByText('Step 5')).toBeInTheDocument();
        expect(choiceNames('Repeat')).toEqual(['None', '2×', '3×', '4×', '8×']);
        expect(choiceNames('Plays')).toEqual(['Always', 'Fill', 'Not fill', 'First', 'Not first']);
        expect(choiceNames('Chance')).toEqual(['100%', '75%', '50%', '25%', '10%']);
        expect(choiceNames('Timing')).toEqual(['-25%', '-10%', 'On beat', '+10%', '+25%']);
        expect(choiceNames('Sound')).toEqual(["Pad's own", ...BASE_ENGINES.map(([name]) => name)]);
    });

    it('marks what is set on a step that is off', () => {
        const { cell } = renderStepGrid({
            step: { retriggerCount: 3, condition: 'first', probability: 0.25, microTiming: -0.1, soundLock: 'clave' },
        });
        openCardByKeyboard(cell);

        expect(chosenNames('Repeat')).toEqual(['4×']);
        expect(chosenNames('Plays')).toEqual(['First']);
        expect(chosenNames('Chance')).toEqual(['25%']);
        expect(chosenNames('Timing')).toEqual(['-10%']);
        expect(chosenNames('Sound')).toEqual(['Clave']);
    });

    it.each(ROW_CASES)('writes $value once from "$choice" in $group and closes', (setting) => {
        const { cell, writes } = renderStepGrid({ step: setting.step });
        openCardByKeyboard(cell);

        fireEvent.click(getChoice(setting.group, setting.choice));

        expect(writtenOnly(writes, setting.write)).toEqual([[0, 4, setting.value]]);
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it.each([...BASE_ENGINES, ...MODAL_ENGINES])('locks the step to %s (%s) once and closes', (name, engine) => {
        const { cell, writes } = renderStepGrid({ modalVoicing: 'named' });
        openCardByKeyboard(cell);

        fireEvent.click(getChoice('Sound', name));

        expect(writtenOnly(writes, 'onSetSoundLock')).toEqual([[0, 4, engine]]);
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it("clears a lock with Pad's own", () => {
        const { cell, writes } = renderStepGrid({ step: { soundLock: 'cowbell' } });
        openCardByKeyboard(cell);

        fireEvent.click(getChoice('Sound', "Pad's own"));

        expect(writtenOnly(writes, 'onSetSoundLock')).toEqual([[0, 4, null]]);
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it.each([
        ['Repeat', 'None'],
        ['Plays', 'Always'],
        ['Chance', '100%'],
        ['Timing', 'On beat'],
        ['Sound', "Pad's own"],
    ])('only closes when the choice already chosen in %s is chosen again', (group, choice) => {
        const { cell, writes } = renderStepGrid();
        openCardByKeyboard(cell);
        expect(chosenNames(group)).toEqual([choice]);

        fireEvent.click(getChoice(group, choice));

        for (const spy of Object.values(writes)) {
            expect(spy).not.toHaveBeenCalled();
        }
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('says a saved value that is not among the choices after the label, with none chosen', () => {
        const { cell } = renderStepGrid({ step: { retriggerCount: 5, probability: 0.6, microTiming: -0.5 } });
        openCardByKeyboard(cell);

        expect(chosenNames('Repeat 6×')).toEqual([]);
        expect(chosenNames('Chance 60%')).toEqual([]);
        expect(chosenNames('Timing -50%')).toEqual([]);
    });

    it('says a modal lock saved in an old kit beside Sound and offers no modal engine', () => {
        const { cell, writes } = renderStepGrid({ step: { soundLock: 'modal-metal' } });
        openCardByKeyboard(cell);

        expect(chosenNames('Sound Metal')).toEqual([]);
        expect(choiceNames('Sound Metal')).toEqual(["Pad's own", ...BASE_ENGINES.map(([name]) => name)]);

        fireEvent.click(getChoice('Sound Metal', "Pad's own"));
        expect(writtenOnly(writes, 'onSetSoundLock')).toEqual([[0, 4, null]]);
    });

    it('offers the four modal engines to a kit with named modal voicing', () => {
        const { cell } = renderStepGrid({ modalVoicing: 'named' });
        openCardByKeyboard(cell);

        expect(choiceNames('Sound')).toEqual([
            "Pad's own",
            ...BASE_ENGINES.map(([name]) => name),
            ...MODAL_ENGINES.map(([name]) => name),
        ]);
    });
});

/** Gives every choice the box the card's layout would: five across a row, three across the sounds. */
function layOutChoices(card: HTMLElement): void {
    for (const row of card.querySelectorAll('[data-step-row]')) {
        const items = row.querySelectorAll<HTMLElement>('[role="menuitemradio"]');
        const isSoundRow = row.closest('[role="group"]') !== row;
        const left = isSoundRow ? 0 : 60;
        const width = isSoundRow ? 100 : 48;
        for (const [index, item] of items.entries()) {
            vi.spyOn(item, 'getBoundingClientRect').mockReturnValue(new DOMRect(left + index * width, 0, width, 24));
        }
    }
}

function press(key: string, modifiers: Partial<KeyboardEventInit> = {}): boolean {
    const focused = document.activeElement;
    if (!focused) {
        throw new Error('Nothing is focused');
    }
    return fireEvent.keyDown(focused, { key, ...modifiers });
}

function focused(): string {
    const item = document.activeElement;
    const group = item?.closest('[role="group"]')?.getAttribute('aria-labelledby');
    const label = group ? document.getElementById(group)?.textContent : undefined;
    return `${label ?? '?'}: ${item?.textContent ?? ''}`;
}

describe('StepSettingsCard keyboard', () => {
    it('opens on the chosen key of the first row', () => {
        const { cell } = renderStepGrid({ step: { retriggerCount: 2 } });
        openCardByKeyboard(cell);

        expect(focused()).toBe('Repeat: 3×');
    });

    it('opens on the first key when the first row has nothing chosen', () => {
        const { cell } = renderStepGrid({ step: { retriggerCount: 5 } });
        openCardByKeyboard(cell);

        expect(focused()).toBe('Repeat 6×: None');
    });

    it('moves inside a row with Left and Right, wrapping, and to its ends with Home and End', () => {
        const { cell } = renderStepGrid();
        openCardByKeyboard(cell);

        press('ArrowLeft');
        expect(focused()).toBe('Repeat: 8×');
        press('ArrowRight');
        expect(focused()).toBe('Repeat: None');
        press('ArrowRight');
        expect(focused()).toBe('Repeat: 2×');
        press('End');
        expect(focused()).toBe('Repeat: 8×');
        press('Home');
        expect(focused()).toBe('Repeat: None');
    });

    it('moves Up and Down to the nearest key, through the sound columns, and stops at the ends', () => {
        const { cell } = renderStepGrid();
        layOutChoices(openCardByKeyboard(cell));

        press('ArrowUp');
        expect(focused()).toBe('Repeat: None');

        press('End');
        press('ArrowDown');
        expect(focused()).toBe('Plays: Not first');
        press('ArrowDown');
        press('ArrowDown');
        expect(focused()).toBe('Timing: +25%');

        press('ArrowDown');
        expect(focused()).toBe('Sound: Snare 808');
        press('ArrowRight');
        expect(focused()).toBe("Sound: Pad's own");
        press('ArrowLeft');
        press('ArrowLeft');
        press('ArrowDown');
        expect(focused()).toBe('Sound: Closed hat');
        press('ArrowUp');
        expect(focused()).toBe('Sound: Kick 808');
        press('ArrowLeft');
        press('ArrowUp');
        expect(focused()).toBe('Timing: -25%');

        for (let row = 0; row < 8; row += 1) {
            press('ArrowDown');
        }
        const last = focused();
        press('ArrowDown');
        expect(focused()).toBe(last);
    });

    it.each(['Enter', ' '])('chooses the focused key with %j and returns to the step', (key) => {
        const { cell, writes } = renderStepGrid();
        openCardByKeyboard(cell);
        press('ArrowRight');

        press(key);

        expect(writes.onSetRetrigger.mock.calls).toEqual([[0, 4, 1]]);
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(cell).toHaveFocus();
        expect(writes.onToggleStep).not.toHaveBeenCalled();
    });

    it.each(['Escape', 'Tab'])('closes on %s without writing and returns to the step', (key) => {
        const { cell, writes } = renderStepGrid();
        openCardByKeyboard(cell);

        press(key);

        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(cell).toHaveFocus();
        for (const spy of Object.values(writes)) {
            expect(spy).not.toHaveBeenCalled();
        }
    });

    it('returns to the step after a right click opened it', () => {
        const { cell } = renderStepGrid();
        fireEvent.contextMenu(cell, { clientX: 40, clientY: 50 });
        expect(focused()).toBe('Repeat: None');

        press('Escape');

        expect(cell).toHaveFocus();
    });

    it.each(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'Enter', ' ', 'Escape', 'Tab'])(
        'keeps %j from everything behind the card',
        (key) => {
            const onAncestorKeyDown = vi.fn();
            const onWindowKeyDown = vi.fn();
            const { cell } = renderStepGrid({ onAncestorKeyDown });
            openCardByKeyboard(cell);
            onAncestorKeyDown.mockClear();
            window.addEventListener('keydown', onWindowKeyDown);

            const notPrevented = press(key);
            window.removeEventListener('keydown', onWindowKeyDown);

            expect(notPrevented).toBe(false);
            expect(onAncestorKeyDown).not.toHaveBeenCalled();
            expect(onWindowKeyDown).not.toHaveBeenCalled();
        }
    );

    it.each([
        ['Escape', { shiftKey: true }],
        ['Home', { metaKey: true }],
        ['Tab', { ctrlKey: true }],
    ])('leaves the chord %s with %o to the app and the browser', (key, modifiers) => {
        const { cell } = renderStepGrid();
        openCardByKeyboard(cell);

        const notPrevented = press(key, modifiers);

        expect(notPrevented).toBe(true);
        expect(screen.getByRole('menu')).toBeInTheDocument();
    });
});

describe('StepSettingsCard placement', () => {
    const CARD_HEIGHT = 400;

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    function openAt(clientX: number, clientY: number, windowHeight = 700): HTMLElement {
        vi.stubGlobal('innerWidth', 1200);
        vi.stubGlobal('innerHeight', windowHeight);
        vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(CARD_HEIGHT);
        const { cell } = renderStepGrid();
        fireEvent.contextMenu(cell, { clientX, clientY });
        return screen.getByRole('menu', { name: 'Step Settings' });
    }

    it.each([
        { corner: 'top left', x: 0, y: 0, left: '8px', top: '8px' },
        { corner: 'top right', x: 1199, y: 10, left: '832px', top: '10px' },
        { corner: 'bottom left', x: 20, y: 699, left: '20px', top: '299px' },
        { corner: 'bottom right', x: 1199, y: 699, left: '832px', top: '299px' },
        { corner: 'the lower middle', x: 500, y: 450, left: '500px', top: '50px' },
        { corner: 'mid window', x: 500, y: 350, left: '500px', top: '292px' },
    ])('stands whole inside the window from $corner', ({ x, y, left, top }) => {
        const card = openAt(x, y);

        expect(card.style.left).toBe(left);
        expect(card.style.top).toBe(top);
        // jsdom writes `calc(100vh - Npx)` back with its terms turned round.
        expect(card.style.maxHeight).toBe(`calc(-${Number.parseInt(top, 10) + 8}px + 100vh)`);
    });

    it('takes the whole height of a very low window and scrolls', () => {
        const card = openAt(500, 200, 300);

        expect(card.style.top).toBe('8px');
        expect(card.style.maxHeight).toBe('calc(-16px + 100vh)');
        expect(card.style.overflowY).toBe('auto');
    });
});

describe('StepSettingsCard opening', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it.each(['L', 'ContextMenu'])('opens on "%s"', (key) => {
        const { cell } = renderStepGrid();
        cell.focus();

        fireEvent.keyDown(cell, { key });

        expect(screen.getByRole('menu', { name: 'Step Settings' })).toBeInTheDocument();
    });

    it('stands inside a narrow window', () => {
        vi.stubGlobal('innerWidth', 300);
        const { cell } = renderStepGrid();

        fireEvent.contextMenu(cell, { clientX: 250, clientY: 20 });

        expect(screen.getByRole('menu', { name: 'Step Settings' }).style.left).toBe('8px');
    });

    it('shows only the settings something can write', () => {
        const { cell } = renderStepGrid({ unwritable: ['onSetCondition', 'onSetSoundLock'] });

        openCardByKeyboard(cell);

        expect(screen.getAllByRole('group')).toHaveLength(3);
        expect(screen.queryByRole('group', { name: 'Plays' })).toBeNull();
        expect(screen.queryByRole('group', { name: 'Sound' })).toBeNull();
    });

    it('takes the arrows while the card itself holds the focus', () => {
        const { cell } = renderStepGrid();
        const card = openCardByKeyboard(cell);
        card.focus();

        fireEvent.keyDown(card, { key: 'ArrowDown' });

        expect(document.activeElement).toBe(getChoice('Repeat', 'None'));
    });
});
