import { type ReactElement, useState } from 'react';

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DeviceKnob } from '../DeviceKnob';
import { formatStepDecimals } from '../knobMath';
import { type RotaryKnobProps } from '../RotaryKnob';

const knob = (): HTMLElement => screen.getByRole('slider', { name: 'Ratio' });

describe('DeviceKnob', () => {
    it('names the knob and says its value, and hides the printed copies so nothing is read twice', () => {
        render(<DeviceKnob size="panel" name="Ratio" valueText="4.0:1" value={40} onChange={vi.fn()} />);

        expect(knob()).toHaveAttribute('aria-valuetext', '4.0:1');
        expect(screen.getByText('Ratio')).toHaveAttribute('aria-hidden', 'true');
        expect(screen.getByText('4.0:1')).toHaveAttribute('aria-hidden', 'true');
    });

    it('puts a value control in the printed value’s place, with the line’s look and in reach', () => {
        render(
            <DeviceKnob
                size="panel"
                name="Ratio"
                valueText="4.0:1"
                value={40}
                onChange={vi.fn()}
                valueControl={<button type="button">Type it</button>}
            />
        );
        const line = screen.getByRole('button', { name: 'Type it' }).parentElement;

        expect(line).not.toHaveAttribute('aria-hidden');
        expect(line).toHaveClass('mt-0.5', 'font-mono', 'tabular-nums');
        expect(screen.queryByText('4.0:1')).not.toBeInTheDocument();
    });

    it('prints the name under the knob and the value under the name, each on one line', () => {
        render(<DeviceKnob size="panel" name="Ratio" valueText="4.0:1" value={40} onChange={vi.fn()} />);

        expect(Array.from(knob().parentElement?.children ?? [], (child) => child.textContent)).toEqual([
            '',
            'Ratio',
            '4.0:1',
        ]);
        expect(screen.getByText('Ratio')).toHaveClass('mt-[7px]', 'whitespace-nowrap', 'text-text-tertiary');
        expect(screen.getByText('4.0:1')).toHaveClass('mt-0.5', 'whitespace-nowrap', 'font-mono', 'tabular-nums');
    });

    it('draws a card knob at 36px with its lines set closer', () => {
        render(<DeviceKnob size="card" name="Ratio" valueText="4.0:1" value={40} onChange={vi.fn()} />);

        expect(knob().querySelector('[style*="conic-gradient"]')).toHaveStyle({ width: '36px', height: '36px' });
        expect(screen.getByText('Ratio')).toHaveClass('mt-[5px]', 'leading-[14px]', 'text-[11px]');
        expect(screen.getByText('4.0:1')).toHaveClass('mt-px', 'leading-[14px]', 'text-[11px]');
    });

    it.each(['panel-xs', 'panel-sm', 'panel', 'panel-lg'] as const)('keeps the line spacing of the %s size', (size) => {
        render(<DeviceKnob size={size} name="Ratio" valueText="4.0:1" value={40} onChange={vi.fn()} />);

        expect(screen.getByText('Ratio')).toHaveClass('mt-[7px]', 'leading-[13px]');
        expect(screen.getByText('4.0:1')).toHaveClass('mt-0.5', 'leading-[13px]');
    });

    it('draws the knob at the panel size it is given', () => {
        render(<DeviceKnob size="panel-lg" name="Ratio" valueText="4.0:1" value={40} onChange={vi.fn()} />);

        expect(knob().querySelector('[style*="conic-gradient"]')).toHaveStyle({ width: '78px', height: '78px' });
    });

    it('passes the knob behaviour through: keys, reset, context menu and modulation', () => {
        const onChange = vi.fn();
        const onContextMenu = vi.fn();
        render(
            <DeviceKnob
                size="panel"
                name="Ratio"
                valueText="4.0:1"
                value={40}
                step={1}
                defaultValue={20}
                onChange={onChange}
                onContextMenu={onContextMenu}
                modulations={[{ id: 'lfo', amount: 0.25, color: 'red' }]}
            />
        );

        fireEvent.keyDown(knob(), { key: 'ArrowUp' });
        fireEvent.keyUp(knob(), { key: 'ArrowUp' });
        expect(onChange).toHaveBeenLastCalledWith(41, false);
        fireEvent.doubleClick(knob());
        expect(onChange).toHaveBeenLastCalledWith(20, false);
        fireEvent.contextMenu(knob());
        expect(onContextMenu).toHaveBeenCalledOnce();
        expect(knob().querySelector('[data-modulation-halo="lfo"]')).toBeInTheDocument();
    });

    it('fades only the dial of a disabled knob, with quiet unfaded text, keeps the reason and refuses input', () => {
        const onChange = vi.fn();
        render(
            <DeviceKnob
                size="panel"
                name="Ratio"
                valueText="4.0:1"
                value={40}
                onChange={onChange}
                disabled
                title="Fixed in this mode."
            />
        );

        expect(knob()).toHaveClass('opacity-45');
        expect(knob()).toHaveAttribute('aria-disabled', 'true');
        expect(knob()).toHaveAttribute('title', 'Fixed in this mode.');
        for (const text of ['Ratio', '4.0:1']) {
            expect(screen.getByText(text)).toHaveClass('text-text-tertiary');
            expect(screen.getByText(text)).not.toHaveClass('opacity-45');
            expect(screen.getByText(text).className).not.toMatch(/\bopacity-\d/);
        }
        expect(screen.getByText('4.0:1')).not.toHaveClass('text-text-primary');
        // The wrapper stays undimmed, so the knob is not dimmed twice.
        expect(knob().parentElement).not.toHaveClass('opacity-45');
        fireEvent.keyDown(knob(), { key: 'ArrowUp' });
        expect(onChange).not.toHaveBeenCalled();
    });

    it('leaves an enabled knob and its lines at full strength', () => {
        render(<DeviceKnob size="panel" name="Ratio" valueText="4.0:1" value={40} onChange={vi.fn()} />);

        expect(screen.getByText('Ratio')).not.toHaveClass('opacity-45');
        expect(screen.getByText('4.0:1')).not.toHaveClass('opacity-45');
    });

    it('fades only the dial of a dimmed knob, and quietens its text without fading it', () => {
        render(<DeviceKnob size="panel" name="Ratio" valueText="4.0:1" value={40} onChange={vi.fn()} dimmed />);

        expect(knob().querySelector('[style*="conic-gradient"]')).toHaveClass('opacity-45');
        expect(knob()).not.toHaveClass('opacity-45');
        expect(knob()).toHaveClass('cursor-ns-resize');
        expect(knob()).not.toHaveAttribute('aria-disabled');
        for (const text of ['Ratio', '4.0:1']) {
            expect(screen.getByText(text)).toHaveClass('text-text-tertiary');
            expect(screen.getByText(text)).not.toHaveClass('text-text-primary');
            expect(screen.getByText(text)).not.toHaveClass('opacity-45');
            expect(screen.getByText(text).className).not.toMatch(/\bopacity-\d/);
        }
        expect(knob().parentElement).not.toHaveClass('opacity-45');
    });

    it('fades only the dial of a knob that is both dimmed and disabled, with quiet unfaded text', () => {
        render(
            <DeviceKnob size="panel" name="Ratio" valueText="4.0:1" value={40} onChange={vi.fn()} dimmed disabled />
        );

        expect(knob()).toHaveAttribute('aria-disabled', 'true');
        expect(knob().querySelector('[style*="conic-gradient"]')).toHaveClass('opacity-45');
        expect(knob()).not.toHaveClass('opacity-45');
        for (const text of ['Ratio', '4.0:1']) {
            expect(screen.getByText(text)).toHaveClass('text-text-tertiary');
            expect(screen.getByText(text)).not.toHaveClass('text-text-primary');
            expect(screen.getByText(text)).not.toHaveClass('opacity-45');
            expect(screen.getByText(text).className).not.toMatch(/\bopacity-\d/);
        }
    });

    it('prints an enabled knob with a quiet name and a bright value', () => {
        render(<DeviceKnob size="panel" name="Ratio" valueText="4.0:1" value={40} onChange={vi.fn()} />);

        expect(screen.getByText('Ratio')).toHaveClass('text-text-tertiary');
        expect(screen.getByText('4.0:1')).toHaveClass('text-text-primary');
        expect(screen.getByText('4.0:1')).not.toHaveClass('text-text-tertiary');
    });

    it('says the spoken text in place of the printed value, which stays as it is', () => {
        render(
            <DeviceKnob size="panel" name="Ratio" valueText="4:1" spokenText="4.2:1" value={42} onChange={vi.fn()} />
        );

        expect(knob()).toHaveAttribute('aria-valuetext', '4.2:1');
        expect(screen.getByText('4:1')).toBeInTheDocument();
        expect(screen.queryByText('4.2:1')).not.toBeInTheDocument();
    });

    it('draws the knob component it is given, with the parameter, the name and the value in words', () => {
        const rotaryKnob = vi.fn(({ paramId }: RotaryKnobProps) => <div data-testid="given-knob">{paramId}</div>);
        render(
            <DeviceKnob
                size="panel"
                name="Ratio"
                valueText="4.0:1"
                value={40}
                onChange={vi.fn()}
                paramId="compRatio"
                rotaryKnob={rotaryKnob}
            />
        );

        expect(screen.getByTestId('given-knob')).toHaveTextContent('compRatio');
        expect(screen.queryByRole('slider')).not.toBeInTheDocument();
        expect(rotaryKnob.mock.lastCall?.[0]).toMatchObject({
            paramId: 'compRatio',
            size: 'panel',
            value: 40,
            'aria-label': 'Ratio',
            'aria-valuetext': '4.0:1',
        });
        expect(rotaryKnob.mock.lastCall?.[0]).not.toHaveProperty('rotaryKnob');
    });

    it('does not accept styling, a second label, or mixing formatValue with valueText or spokenText', () => {
        const base = { size: 'panel', name: 'Ratio', valueText: '4.0:1', value: 40, onChange: vi.fn() } as const;
        const formatted = {
            size: 'panel',
            name: 'Ratio',
            formatValue: (v: number) => `${v}`,
            value: 40,
            onChange: vi.fn(),
        } as const;
        render(
            <>
                {/* @ts-expect-error className is not a styling door on this component */}
                <DeviceKnob {...base} className="p-4" />
                {/* @ts-expect-error the name is the only label */}
                <DeviceKnob {...base} label="Other" />
                {/* @ts-expect-error only the device sizes take a name and value */}
                <DeviceKnob {...base} size="md" />
                {/* @ts-expect-error formatValue cannot be combined with valueText */}
                <DeviceKnob {...formatted} valueText="4.0:1" />
                {/* @ts-expect-error formatValue cannot be combined with spokenText */}
                <DeviceKnob {...formatted} spokenText="4.0:1" />
            </>
        );

        expect(screen.getAllByRole('slider')).toHaveLength(5);
    });

    it('drives visible readout and aria-valuetext identically from formatValue', () => {
        render(
            <DeviceKnob
                size="panel"
                name="Ratio"
                value={0.3001}
                min={0.001}
                max={5}
                step={0.001}
                formatValue={(v, fineDecimals) => `${formatStepDecimals(v, 2, fineDecimals)} s`}
                onChange={vi.fn()}
            />
        );

        const valueLine = knob().parentElement?.lastElementChild;
        expect(knob()).toHaveAttribute('aria-valuetext', '0.3001 s');
        expect(valueLine).toHaveTextContent('0.3001 s');
        expect(valueLine?.textContent).toBe('0.3001 s');
    });

    it.each([
        {
            label: 'step 0.01',
            min: 0,
            max: 1,
            step: 0.01,
            start: 0.3,
            initialText: '0.30 s',
            afterArrowText: '0.301 s',
            afterDragText: '0.302 s',
            reservedCh: '7ch',
        },
        {
            label: 'step 0.001',
            min: 0,
            max: 5,
            step: 0.001,
            start: 0.3,
            initialText: '0.30 s',
            afterArrowText: '0.3001 s',
            afterDragText: '0.3034 s',
            reservedCh: '8ch',
        },
    ])(
        'shows and speaks fine precision for $label across Shift+Arrow and Shift+drag with stable minWidth',
        ({ min, max, step, start, initialText, afterArrowText, afterDragText, reservedCh }) => {
            function Controlled(): ReactElement {
                const [val, setVal] = useState(start);
                return (
                    <DeviceKnob
                        size="panel"
                        name="Ratio"
                        value={val}
                        min={min}
                        max={max}
                        step={step}
                        formatValue={(v, fineDecimals) => `${formatStepDecimals(v, 2, fineDecimals)} s`}
                        onChange={(next) => setVal(next)}
                    />
                );
            }
            render(<Controlled />);

            const slider = knob();
            Object.assign(slider, { setPointerCapture: vi.fn(), releasePointerCapture: vi.fn() });
            const valueLine = slider.parentElement?.lastElementChild as HTMLElement;

            expect(slider).toHaveAttribute('aria-valuetext', initialText);
            expect(valueLine.textContent).toBe(initialText);
            expect(valueLine.style.minWidth).toBe(reservedCh);
            expect(valueLine).toHaveClass('text-center');

            fireEvent.keyDown(slider, { key: 'ArrowUp', shiftKey: true });
            fireEvent.keyUp(slider, { key: 'ArrowUp', shiftKey: true });

            expect(slider).toHaveAttribute('aria-valuetext', afterArrowText);
            expect(valueLine.textContent).toBe(afterArrowText);
            expect(valueLine.style.minWidth).toBe(reservedCh);

            fireEvent.pointerDown(slider, { button: 0, pointerId: 1, clientY: 100 });
            fireEvent.pointerMove(slider, { pointerId: 1, clientY: 99, shiftKey: true });
            fireEvent.pointerUp(slider, { pointerId: 1 });

            expect(slider).toHaveAttribute('aria-valuetext', afterDragText);
            expect(valueLine.textContent).toBe(afterDragText);
            expect(valueLine.style.minWidth).toBe(reservedCh);
        }
    );

    it('keeps integer knobs free of decimals and fractional steps with tight minWidth', () => {
        function Controlled(): ReactElement {
            const [val, setVal] = useState(3);
            return (
                <DeviceKnob
                    size="panel"
                    name="Ratio"
                    value={val}
                    min={1}
                    max={8}
                    step={1}
                    fineStep={1}
                    formatValue={(v, fineDecimals) => {
                        expect(fineDecimals).toBe(0);
                        return String(Math.round(v));
                    }}
                    onChange={(next) => setVal(next)}
                />
            );
        }
        render(<Controlled />);

        const slider = knob();
        const valueLine = slider.parentElement?.lastElementChild as HTMLElement;
        expect(valueLine.style.minWidth).toBe('1ch');

        fireEvent.keyDown(slider, { key: 'ArrowUp', shiftKey: true });
        fireEvent.keyUp(slider, { key: 'ArrowUp', shiftKey: true });

        expect(slider).toHaveAttribute('aria-valuenow', '4');
        expect(slider).toHaveAttribute('aria-valuetext', '4');
        expect(valueLine.textContent).toBe('4');
    });

    it('keeps large-step knobs free of decimals', () => {
        render(
            <DeviceKnob
                size="panel"
                name="Ratio"
                value={40}
                min={0}
                max={100}
                step={10}
                fineStep={1}
                formatValue={(v, fineDecimals) => {
                    expect(fineDecimals).toBe(0);
                    return `${formatStepDecimals(v, 0, fineDecimals)}%`;
                }}
                onChange={vi.fn()}
            />
        );

        expect(knob()).toHaveAttribute('aria-valuetext', '40%');
        expect(knob().parentElement?.lastElementChild?.textContent).toBe('40%');
    });

    it('reserves width from max - fineStep even when starting at a shorter unit-switched value', () => {
        const formatTime = (v: number, fineDecimals: number) =>
            v < 0.1
                ? `${formatStepDecimals(v * 1000, 0, Math.max(0, fineDecimals - 3))} ms`
                : `${formatStepDecimals(v, 2, fineDecimals)} s`;

        render(
            <DeviceKnob
                size="panel"
                name="Ratio"
                value={0.05}
                min={0.001}
                max={5}
                step={0.001}
                formatValue={formatTime}
                onChange={vi.fn()}
            />
        );

        const valueLine = knob().parentElement?.lastElementChild as HTMLElement;
        expect(valueLine.textContent).toBe('50 ms');
        expect(knob()).toHaveAttribute('aria-valuetext', '50 ms');
        expect(valueLine.style.minWidth).toBe('8ch');
    });

    it('renders valueControl without minWidth while still using formatValue for aria-valuetext', () => {
        render(
            <DeviceKnob
                size="panel"
                name="Ratio"
                value={0.3001}
                min={0}
                max={5}
                step={0.001}
                formatValue={(v, fineDecimals) => `${formatStepDecimals(v, 2, fineDecimals)} s`}
                valueControl={<button type="button">Type it</button>}
                onChange={vi.fn()}
            />
        );

        const line = screen.getByRole('button', { name: 'Type it' }).parentElement as HTMLElement;
        expect(knob()).toHaveAttribute('aria-valuetext', '0.3001 s');
        expect(line).not.toHaveAttribute('aria-hidden');
        expect(line.style.minWidth).toBe('');
    });
});
