import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { getChoice, openCardByKeyboard, renderStepGrid } from '../../../__tests__/renderStepGrid';
import { type DrumEngineType } from '../../../models/ToasterKit';
import { getStepEngineName } from '../stepEngineNames';

function queryCard(): HTMLElement | null {
    return screen.queryByRole('menu', { name: 'Step Settings' });
}

describe('StepSettingsCard when its step goes', () => {
    it.each([
        { what: 'fewer bars', shown: { bars: 2 }, changed: { bars: 1 }, step: 20 },
        { what: 'a shorter bar', shown: {}, changed: { stepsPerBar: 4 }, step: 4 },
    ])('closes for good with $what', ({ shown, changed, step }) => {
        const { change } = renderStepGrid(shown);
        openCardByKeyboard(screen.getByTestId(`toaster-step-0-${step}`));

        change(changed);
        expect(queryCard()).toBeNull();

        change(shown);
        expect(queryCard()).toBeNull();
    });

    it('stays open while its step is still shown', () => {
        const { cell, change } = renderStepGrid();
        openCardByKeyboard(cell);

        change({ stepsPerBar: 8 });

        expect(queryCard()).not.toBeNull();
    });

    it('stays open while the pattern plays on, and a resize then still closes it', () => {
        const { cell, change } = renderStepGrid();
        openCardByKeyboard(cell);

        change({ currentStep: 1 });
        change({ currentStep: 2 });
        expect(queryCard()).not.toBeNull();

        act(() => {
            window.dispatchEvent(new Event('resize'));
        });
        expect(queryCard()).toBeNull();
    });
});

describe('StepSettingsCard when another pattern becomes active', () => {
    it('closes for good and writes nothing', () => {
        const { cell, change, writes } = renderStepGrid();
        openCardByKeyboard(cell);

        change({ patternId: 'A2' });
        expect(queryCard()).toBeNull();

        change({ patternId: 'A1' });
        expect(queryCard()).toBeNull();
        for (const write of Object.values(writes)) {
            expect(write).not.toHaveBeenCalled();
        }
    });
});

describe('StepSettingsCard with a saved value beside a key', () => {
    it.each([
        {
            setting: 'microTiming',
            saved: -0.10000000000000002,
            group: 'Timing',
            key: '-10%',
            write: 'onSetMicroTiming',
        },
        { setting: 'probability', saved: 0.7500000000000001, group: 'Chance', key: '75%', write: 'onSetProbability' },
    ] as const)('lights $key for $saved and writes nothing', ({ setting, saved, group, key, write }) => {
        const { cell, writes } = renderStepGrid({ step: { [setting]: saved } });
        openCardByKeyboard(cell);

        const choice = getChoice(group, key);
        expect(choice.getAttribute('aria-checked')).toBe('true');
        fireEvent.click(choice);

        expect(writes[write]).not.toHaveBeenCalled();
        expect(queryCard()).toBeNull();
    });

    it.each([
        { setting: 'probability', saved: 0.996, heading: 'Chance 99.6%' },
        { setting: 'probability', saved: 0.2501, heading: 'Chance 25.01%' },
        { setting: 'probability', saved: 0.6, heading: 'Chance 60%' },
        // Just outside the tolerance, so it is another value than 50%.
        { setting: 'probability', saved: 0.500002, heading: 'Chance 50.0002%' },
        { setting: 'microTiming', saved: 0.004, heading: 'Timing +0.4%' },
        { setting: 'microTiming', saved: -0.252, heading: 'Timing -25.2%' },
        { setting: 'microTiming', saved: 0.05, heading: 'Timing +5%' },
    ] as const)('names $saved "$heading" and lights no key', ({ setting, saved, heading }) => {
        const { cell } = renderStepGrid({ step: { [setting]: saved } });
        openCardByKeyboard(cell);

        const group = screen.getByRole('group', { name: heading });

        expect(group.querySelector('[aria-checked="true"]')).toBeNull();
    });
});

describe('StepSettingsCard when the window or the kit changes under it', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('closes when the window is resized', () => {
        const { cell } = renderStepGrid();
        openCardByKeyboard(cell);

        act(() => {
            window.dispatchEvent(new Event('resize'));
        });

        expect(queryCard()).toBeNull();
        expect(document.activeElement).toBe(cell);
    });

    it('measures and places itself again when a kit offers more sounds', () => {
        let height = 300;
        vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => height);
        const { cell, change } = renderStepGrid();
        fireEvent.contextMenu(cell, { clientX: 40, clientY: window.innerHeight - 1 });
        const card = screen.getByRole('menu', { name: 'Step Settings' });
        const before = Number.parseInt(card.style.top, 10);

        height = 400;
        change({ modalVoicing: 'named' });

        expect(Number.parseInt(card.style.top, 10)).toBe(before - 100);
    });

    it('keeps the focus in the card when the focused sound goes', () => {
        const { cell, change } = renderStepGrid({ modalVoicing: 'named' });
        const card = openCardByKeyboard(cell);
        getChoice('Sound', 'Metal').focus();

        change({ modalVoicing: undefined });

        expect(card.contains(document.activeElement)).toBe(true);
        expect(document.activeElement).not.toBe(card);
    });

    it('leaves the focus where it is when the focused sound stays', () => {
        const { cell, change } = renderStepGrid();
        openCardByKeyboard(cell);
        const clave = getChoice('Sound', 'Clave');
        clave.focus();

        change({ modalVoicing: 'named' });

        expect(document.activeElement).toBe(clave);
    });
});

describe('StepSettingsCard names', () => {
    it('describes the card by its pad and step and keeps its name', () => {
        const { cell } = renderStepGrid();

        const card = openCardByKeyboard(cell);

        expect(card.getAttribute('aria-label')).toBe('Step Settings');
        expect(card).toHaveAccessibleDescription(/Kick\s*Step 5/u);
    });

    const ENGINES: Record<DrumEngineType, true> = {
        'kick-808': true,
        'fm-kick': true,
        'snare-808': true,
        'hihat-closed': true,
        'hihat-open': true,
        clap: true,
        cowbell: true,
        clave: true,
        rimshot: true,
        maracas: true,
        'tom-808-low': true,
        'tom-808-mid': true,
        'tom-808-high': true,
        'conga-808-low': true,
        'conga-808-high': true,
        'kick-909': true,
        'clap-909': true,
        'hihat-909': true,
        'cr78-drum': true,
        'cr78-metallic': true,
        'kick-analog': true,
        'snare-analog': true,
        'hihat-fm-closed': true,
        'hihat-fm-open': true,
        tom: true,
        cymbal: true,
        shaker: true,
        'perc-generic': true,
        brush: true,
        'cross-stick': true,
        'modal-tabla': true,
        'modal-bongo': true,
        'modal-woodblock': true,
        'modal-metal': true,
        'fm-perc': true,
        sample: true,
    };

    it('gives every engine a name no other engine has', () => {
        const isEngine = (value: string): value is DrumEngineType => Object.hasOwn(ENGINES, value);
        const engines = Object.keys(ENGINES).filter(isEngine);

        const names = engines.map(getStepEngineName);

        expect(names.filter((name, index) => names.indexOf(name) !== index)).toEqual([]);
    });
});
