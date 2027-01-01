import { createRef } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { parseStylesheet, type StylesheetRule } from '../../../styles/testing/mainStylesheetRules';
import { readStylesheet } from '../../../styles/testing/readStylesheet';
import { DawCompactSelect } from '../DawCompactSelect';

const WEIGHT_CLASS = /(?:^|\s)(?:font-(?:normal|medium|semibold|bold|\[\d)|\[font-weight:)/u;

const chevronUtilityBody = (): string => {
    const mainStylesheet = readStylesheet('src/styles/main.css');
    return /@utility daw-select-chevron \{([\s\S]*?)\n\}/u.exec(mainStylesheet)?.[1] ?? '';
};

// The stylesheet scanner reads no utility, so the utility's block is rewritten as the two rules it compiles to.
const chevronRules = (): readonly StylesheetRule[] => {
    const [base = '', forced = ''] = chevronUtilityBody().split('@media (forced-colors: active) {');
    return parseStylesheet(
        `.daw-select-chevron {${base}}
        @media (forced-colors: active) { .daw-select-chevron {${forced.replace(/\}\s*$/u, '')}} }`
    );
};

describe('DawCompactSelect', () => {
    it('should render options', () => {
        render(
            <DawCompactSelect tone="inset" aria-label="Shape">
                <option value="a">A</option>
                <option value="b">B</option>
            </DawCompactSelect>
        );
        expect(screen.getByRole('combobox', { name: 'Shape' })).toHaveClass('daw-recess');
    });

    it('draws a disabled select value in the unavailable colour, not by opacity', () => {
        render(
            <DawCompactSelect aria-label="Shape" disabled>
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const select = screen.getByRole('combobox', { name: 'Shape' });
        expect(select).toHaveClass('disabled:text-label-unavailable');
        expect(select.className).not.toMatch(/opacity-/u);
    });

    it('turns the arrow of a disabled select to the unavailable colour, and to the system one when forced', () => {
        render(
            <DawCompactSelect aria-label="Shape" disabled>
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const select = screen.getByRole('combobox', { name: 'Shape' });
        const declared = (conditional: boolean, property: string): string | undefined =>
            chevronRules()
                .filter((rule) => rule.conditional.length > 0 === conditional)
                .flatMap((rule) => rule.declarations)
                .find((declaration) => declaration.property === property)?.value;

        expect(select).toHaveClass('disabled:[--select-chevron-ink:var(--color-label-unavailable)]');
        expect(declared(false, 'background-image')).toContain('var(--select-chevron-ink, var(--color-choice-idle))');

        // The system arrow is drawn in the select's own colour.
        expect(declared(true, 'appearance')).toBe('auto');
        expect(declared(true, 'background-image')).toBe('none');
        expect(select).toHaveClass('forced-colors:disabled:text-[GrayText]');
    });

    it('takes the system grey when disabled under forced colours', () => {
        render(
            <DawCompactSelect aria-label="Shape" disabled>
                <option value="a">A</option>
            </DawCompactSelect>
        );

        expect(screen.getByRole('combobox', { name: 'Shape' })).toHaveClass('forced-colors:disabled:text-[GrayText]');
    });

    it('draws the panel size 28px high with its own chevron and line height, weighted by its size alone', () => {
        render(
            <>
                <DawCompactSelect size="panel" aria-label="Panel">
                    <option value="a">A</option>
                </DawCompactSelect>
                <DawCompactSelect aria-label="Small">
                    <option value="a">A</option>
                </DawCompactSelect>
            </>
        );

        expect(screen.getByRole('combobox', { name: 'Panel' })).toHaveClass(
            'daw-select-chevron',
            'h-7',
            'px-[9px]',
            'pr-[24px]',
            '[--select-chevron-inset:10px]',
            'text-xs',
            'leading-[1.3]'
        );
        expect(screen.getByRole('combobox', { name: 'Panel' }).className).not.toMatch(WEIGHT_CLASS);
        expect(screen.getByRole('combobox', { name: 'Small' })).not.toHaveClass('leading-[1.3]');
        expect(screen.getByRole('combobox', { name: 'Small' }).className).not.toMatch(WEIGHT_CLASS);
    });

    it('draws the sidebar size 26px high with its arrow 7px in from the edge', () => {
        render(
            <DawCompactSelect size="sidebar" aria-label="Sidebar">
                <option value="a">A</option>
            </DawCompactSelect>
        );

        expect(screen.getByRole('combobox', { name: 'Sidebar' })).toHaveClass(
            'h-[26px]',
            'rounded-sm',
            'pl-[9px]',
            'pr-[23px]',
            'daw-select-chevron',
            '[--select-chevron-inset:7px]',
            'text-xs'
        );
    });

    it('draws the chevron from a theme token, and hands forced colours back to the system arrow', () => {
        const rules = chevronRules();
        const declared = (conditional: boolean): Map<string, string> =>
            new Map(
                rules
                    .filter((rule) => rule.conditional.length > 0 === conditional)
                    .flatMap((rule) => rule.declarations.map(({ property, value }) => [property, value]))
            );

        expect(declared(false).get('appearance')).toBe('none');
        expect(declared(false).get('background-image')).toContain('var(--color-choice-idle)');
        expect(declared(false).get('background-image')).not.toMatch(/#|rgb|url\(/u);
        expect(chevronUtilityBody().match(/@[a-z-]+[^{;]*(?=\{)/gu)).toEqual(['@media (forced-colors: active) ']);
        expect(declared(true).get('appearance')).toBe('auto');
        expect(declared(true).get('background-image')).toBe('none');
    });

    it('draws the chevron as a thin line in two halves of one V pointing down', () => {
        const declarations = chevronRules()
            .filter((rule) => rule.conditional.length === 0)
            .flatMap((rule) => rule.declarations);
        const declared = (name: string): string | undefined =>
            declarations
                .find(({ property }) => property === name)
                ?.value.replaceAll(/\s+/gu, ' ')
                .replaceAll('( ', '(')
                .replaceAll(' )', ')');
        // Clear, the token, clear again: a band the icons' stroke wide, with nothing filled beside it.
        const ink = 'var(--select-chevron-ink, var(--color-choice-idle))';
        const band =
            'transparent calc(50% - 0.07px - var(--icon-stroke-width) / 2), ' +
            `${ink} calc(50% + 0.43px - var(--icon-stroke-width) / 2), ` +
            `${ink} calc(50% - 0.07px + var(--icon-stroke-width) / 2), ` +
            'transparent calc(50% + 0.43px + var(--icon-stroke-width) / 2)';

        // The first layer is the left arm, falling to the right; the second rises from the foot.
        expect(declared('background-image')).toBe(`linear-gradient(45deg, ${band}), linear-gradient(-45deg, ${band})`);
        // The first layer lies left of the second, and they meet edge to edge, 2px inside the 10px box.
        expect(declared('background-position')).toBe(
            'right calc(var(--select-chevron-inset, 10px) + 5px) center, ' +
                'right calc(var(--select-chevron-inset, 10px) + 2px) center'
        );
        expect(declared('background-size')).toBe('3px 4px');
        expect(declared('background-repeat')).toBe('no-repeat');
    });

    it('draws the dialog size 28px high with 9px before its label and the chevron lane after it', () => {
        render(
            <DawCompactSelect size="md" aria-label="Shape">
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const select = screen.getByRole('combobox', { name: 'Shape' });

        expect(select).toHaveClass('h-7', 'px-[9px]', 'rounded-sm', 'text-xs');
        expect(select).not.toHaveClass('h-6');
        expect(select).toHaveClass('daw-select-chevron', 'pr-[24px]', '[--select-chevron-inset:10px]');
    });

    it('draws its own chevron in a 24px lane 10px from the edge on the default size', () => {
        render(
            <DawCompactSelect aria-label="Shape">
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const select = screen.getByRole('combobox', { name: 'Shape' });

        expect(select).toHaveClass('daw-select-chevron');
        expect(select).toHaveClass('pr-[24px]');
        expect(select).toHaveClass('[--select-chevron-inset:10px]');
    });

    it('draws the micro chevron in an 18px lane 6px from the edge', () => {
        render(
            <DawCompactSelect aria-label="Shape" size="micro">
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const select = screen.getByRole('combobox', { name: 'Shape' });

        expect(select).toHaveClass('daw-select-chevron');
        expect(select).toHaveClass('pr-[18px]');
        expect(select).toHaveClass('[--select-chevron-inset:6px]');
        expect(select).not.toHaveClass('pr-[24px]');
    });

    it('keeps the lane when a caller pads the select, on either size', () => {
        const { unmount } = render(
            <DawCompactSelect aria-label="Shape" className="px-4 pr-0">
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const select = screen.getByRole('combobox', { name: 'Shape' });

        expect(select).toHaveClass('px-4');
        expect(select).toHaveClass('pr-[24px]');
        expect(select).not.toHaveClass('pr-0');
        unmount();

        render(
            <DawCompactSelect aria-label="Shape" size="micro" className="px-0.5 pr-2">
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const micro = screen.getByRole('combobox', { name: 'Shape' });

        expect(micro).toHaveClass('px-0.5');
        expect(micro).toHaveClass('pr-[18px]');
        expect(micro).not.toHaveClass('pr-2');
    });

    it('draws the slot size 26px high with its arrow 8px in from the edge', () => {
        render(
            <DawCompactSelect size="slot" aria-label="Slot">
                <option value="a">A</option>
            </DawCompactSelect>
        );

        expect(screen.getByRole('combobox', { name: 'Slot' })).toHaveClass(
            'daw-recess',
            'h-[26px]',
            'rounded-sm',
            'pl-[9px]',
            'pr-[24px]',
            'daw-select-chevron',
            '[--select-chevron-inset:8px]',
            'text-xs'
        );
    });

    it('accepts an inline label on the slot size only', () => {
        render(
            <>
                {/* @ts-expect-error the other sizes have no inline label */}
                <DawCompactSelect size="sidebar" inlineLabel="Mode">
                    <option value="a">A</option>
                </DawCompactSelect>
                {/* @ts-expect-error the default size has no inline label */}
                <DawCompactSelect inlineLabel="Model">
                    <option value="a">A</option>
                </DawCompactSelect>
            </>
        );

        expect(screen.getAllByRole('combobox')).toHaveLength(2);
    });

    it('accepts an inline status on the slot size only', () => {
        render(
            <>
                {/* @ts-expect-error the other sizes have no inline status */}
                <DawCompactSelect size="sidebar" inlineStatus={{ text: 'Connected' }}>
                    <option value="a">A</option>
                </DawCompactSelect>
                {/* @ts-expect-error the default size has no inline status */}
                <DawCompactSelect inlineStatus={{ text: 'Connected' }}>
                    <option value="a">A</option>
                </DawCompactSelect>
            </>
        );

        expect(screen.getAllByRole('combobox')).toHaveLength(2);
    });
});

const renderLabelled = (props: { disabled?: boolean } = {}) => {
    render(
        <DawCompactSelect size="slot" inlineLabel="Mode" defaultValue="a" {...props}>
            <option value="a">A</option>
            <option value="b">B</option>
        </DawCompactSelect>
    );
    return { select: screen.getByRole('combobox', { name: 'Mode' }), label: screen.getByText('Mode') };
};

const spyOnShowPicker = (select: HTMLElement) => {
    const showPicker = vi.fn();
    Object.defineProperty(select, 'showPicker', { configurable: true, value: showPicker });
    return showPicker;
};

describe('DawCompactSelect with an inline label', () => {
    it('opens the list and takes focus on a press on the label', () => {
        const { select, label } = renderLabelled();
        const showPicker = spyOnShowPicker(select);

        const unclaimed = fireEvent.mouseDown(label);

        expect(unclaimed).toBe(false);
        expect(showPicker).toHaveBeenCalledOnce();
        expect(select).toHaveFocus();
    });

    it('takes focus on a press on the label where the browser cannot open the list', () => {
        const { select, label } = renderLabelled();
        // The test DOM has no picker, which stands for such a browser.
        expect('showPicker' in select).toBe(false);

        fireEvent.mouseDown(label);

        expect(select).toHaveFocus();
    });

    it('opens nothing on a press on the label while disabled', () => {
        const { select, label } = renderLabelled({ disabled: true });
        const showPicker = spyOnShowPicker(select);

        fireEvent.mouseDown(label);

        expect(showPicker).not.toHaveBeenCalled();
        expect(select).not.toHaveFocus();
    });

    it('opens nothing on a secondary press on the label', () => {
        const { select, label } = renderLabelled();
        const showPicker = spyOnShowPicker(select);

        fireEvent.mouseDown(label, { button: 2 });

        expect(showPicker).not.toHaveBeenCalled();
    });

    it('is named by its label, which is not read a second time', () => {
        const { select, label } = renderLabelled();

        expect(select).toHaveAccessibleName('Mode');
        expect(label).toHaveAttribute('aria-hidden', 'true');
    });

    it('keeps the name the caller gives it', () => {
        render(
            <>
                <DawCompactSelect size="slot" inlineLabel="Mode" aria-label="Stretch mode">
                    <option value="a">A</option>
                </DawCompactSelect>
                <span id="outer-name">Voice model</span>
                <DawCompactSelect size="slot" inlineLabel="Model" aria-labelledby="outer-name">
                    <option value="a">A</option>
                </DawCompactSelect>
            </>
        );

        const [labelled, referenced] = screen.getAllByRole('combobox');

        expect(labelled).toHaveAccessibleName('Stretch mode');
        expect(referenced).toHaveAccessibleName('Voice model');
    });

    it('hands the change, the ref and the test id to the select, and the class name to the recess', () => {
        const onChange = vi.fn();
        const ref = createRef<HTMLSelectElement>();
        render(
            <DawCompactSelect
                ref={ref}
                size="slot"
                inlineLabel="Mode"
                className="w-full"
                data-testid="mode"
                defaultValue="a"
                onChange={(event) => onChange(event.target.value)}
            >
                <option value="a">A</option>
                <option value="b">B</option>
            </DawCompactSelect>
        );
        const select = screen.getByTestId('mode');

        fireEvent.change(select, { target: { value: 'b' } });

        expect(onChange).toHaveBeenCalledExactlyOnceWith('b');
        expect(ref.current).toBe(select);
        expect(select).toBe(screen.getByRole('combobox', { name: 'Mode' }));
        expect(select).not.toHaveClass('w-full');
        expect(select.parentElement).toHaveClass('w-full');
    });

    it('draws the recess round the label and the select, with the focus line on the whole of it', () => {
        const { select, label } = renderLabelled();
        const recess = select.parentElement;

        expect(recess).toContainElement(label);
        expect(recess).toHaveClass('daw-recess', 'h-[26px]', 'has-[:focus-visible]:ring-1');
        expect(recess).toHaveClass(
            'forced-colors:has-[:focus-visible]:outline-2',
            'forced-colors:has-[:focus-visible]:-outline-offset-2',
            'forced-colors:has-[:focus-visible]:outline-[CanvasText]'
        );
        expect(select).not.toHaveClass('daw-recess');
        expect(select).toHaveClass('pr-[24px]', '[--select-chevron-inset:8px]');
        expect(label).toHaveClass('pl-[9px]', 'pr-[6px]', 'text-text-secondary');
    });

    it('greys label and value and ignores the pointer while disabled, without opacity', () => {
        const { select, label } = renderLabelled({ disabled: true });

        expect(select).toBeDisabled();
        expect(select).toHaveClass(
            'disabled:text-label-unavailable',
            'disabled:[--select-chevron-ink:var(--color-label-unavailable)]',
            'forced-colors:disabled:text-[GrayText]'
        );
        expect(label).toHaveClass('group-has-[select:disabled]/recess:text-label-unavailable');
        expect(label).toHaveClass('forced-colors:group-has-[select:disabled]/recess:text-[GrayText]');
        expect(select.parentElement).toHaveClass('has-[select:disabled]:pointer-events-none');
        expect(select.parentElement?.outerHTML).not.toMatch(/opacity-/u);
    });
});

describe('DawCompactSelect with an inline status', () => {
    it('renders the status word with its tone class and places the chevron on the outer recess', () => {
        render(
            <DawCompactSelect
                size="slot"
                aria-label="MIDI input device"
                inlineStatus={{ text: 'Connected', tone: 'success' }}
                defaultValue="a"
            >
                <option value="a">Lark 49</option>
            </DawCompactSelect>
        );
        const select = screen.getByRole('combobox', { name: 'MIDI input device' });
        const status = screen.getByText('Connected');
        const recess = select.parentElement;

        expect(status).toHaveClass('text-state-success', 'text-[11px]', 'leading-[15px]', 'pr-2');
        expect(recess).toHaveClass('daw-recess', 'daw-select-chevron', '[--select-chevron-inset:8px]', 'pr-[24px]');
        expect(select).toHaveClass('appearance-none', 'forced-colors:appearance-auto', 'pl-[9px]', 'pr-1.5');
        expect(select.nextElementSibling).toBe(status);
    });

    it('defaults the status tone to neutral', () => {
        render(
            <DawCompactSelect size="slot" aria-label="Device" inlineStatus={{ text: 'Idle' }} defaultValue="a">
                <option value="a">A</option>
            </DawCompactSelect>
        );

        expect(screen.getByText('Idle')).toHaveClass('text-text-tertiary');
    });

    it('opens the list and takes focus on a press on the status or outer recess', () => {
        render(
            <DawCompactSelect
                size="slot"
                aria-label="Device"
                inlineStatus={{ text: 'Connected', tone: 'success' }}
                defaultValue="a"
            >
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const select = screen.getByRole('combobox', { name: 'Device' });
        const status = screen.getByText('Connected');
        const recess = select.parentElement;
        if (!recess) {
            throw new TypeError('Expected recess wrapper');
        }
        const showPicker = spyOnShowPicker(select);

        const statusUnclaimed = fireEvent.mouseDown(status);
        expect(statusUnclaimed).toBe(false);
        expect(showPicker).toHaveBeenCalledTimes(1);
        expect(select).toHaveFocus();

        select.blur();
        const recessUnclaimed = fireEvent.mouseDown(recess);
        expect(recessUnclaimed).toBe(false);
        expect(showPicker).toHaveBeenCalledTimes(2);
        expect(select).toHaveFocus();
    });

    it('ignores a press on the status when disabled or on a secondary button', () => {
        const { unmount } = render(
            <DawCompactSelect
                size="slot"
                aria-label="Device"
                inlineStatus={{ text: 'Unavailable', tone: 'danger' }}
                disabled
                defaultValue="a"
            >
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const disabledSelect = screen.getByRole('combobox', { name: 'Device' });
        const disabledShowPicker = spyOnShowPicker(disabledSelect);
        fireEvent.mouseDown(screen.getByText('Unavailable'));
        expect(disabledShowPicker).not.toHaveBeenCalled();
        expect(disabledSelect).not.toHaveFocus();
        unmount();

        render(
            <DawCompactSelect
                size="slot"
                aria-label="Device"
                inlineStatus={{ text: 'Check', tone: 'warning' }}
                defaultValue="a"
            >
                <option value="a">A</option>
            </DawCompactSelect>
        );
        const select = screen.getByRole('combobox', { name: 'Device' });
        const showPicker = spyOnShowPicker(select);
        fireEvent.mouseDown(screen.getByText('Check'), { button: 2 });
        expect(showPicker).not.toHaveBeenCalled();
        expect(screen.getByText('Check')).toHaveClass('text-state-warning');
    });
});
