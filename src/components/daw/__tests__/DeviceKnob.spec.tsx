import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DeviceKnob } from '../DeviceKnob';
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

    it('does not accept styling or a second label', () => {
        const base = { size: 'panel', name: 'Ratio', valueText: '4.0:1', value: 40, onChange: vi.fn() } as const;
        render(
            <>
                {/* @ts-expect-error className is not a styling door on this component */}
                <DeviceKnob {...base} className="p-4" />
                {/* @ts-expect-error the name is the only label */}
                <DeviceKnob {...base} label="Other" />
                {/* @ts-expect-error only the device sizes take a name and value */}
                <DeviceKnob {...base} size="md" />
            </>
        );

        expect(screen.getAllByRole('slider')).toHaveLength(3);
    });
});
