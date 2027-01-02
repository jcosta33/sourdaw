import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, onTestFinished, vi } from 'vitest';

import { BipolarSlider } from '../bipolar-slider';

describe('BipolarSlider', () => {
    it('renders its own value readout by default', () => {
        render(<BipolarSlider value={-13} onValueChange={vi.fn()} min={-24} max={24} formatValue={(v) => `${v} dB`} />);
        expect(screen.getByText('-13 dB')).toBeInTheDocument();
    });

    it('renders no readout when showValue is false', () => {
        render(
            <BipolarSlider
                value={-13}
                onValueChange={vi.fn()}
                min={-24}
                max={24}
                showValue={false}
                formatValue={(v) => `${v} dB`}
            />
        );
        expect(screen.queryByText('-13 dB')).not.toBeInTheDocument();
        expect(screen.getByRole('slider', { name: 'Bipolar value' })).toBeInTheDocument();
    });

    it('hides the labelled readout too when showValue is false', () => {
        render(
            <BipolarSlider
                value={-13}
                onValueChange={vi.fn()}
                min={-24}
                max={24}
                label="Gain"
                showValue={false}
                formatValue={(v) => `${v} dB`}
            />
        );
        expect(screen.getByText('Gain')).toBeInTheDocument();
        expect(screen.queryByText('-13 dB')).not.toBeInTheDocument();
    });

    it('maps a typed numeric final value into domain units and commits once', () => {
        const onValueChange = vi.fn();
        const onValueCommit = vi.fn();
        render(
            <BipolarSlider
                value={-20}
                onValueChange={onValueChange}
                onValueCommit={onValueCommit}
                min={-60}
                max={0}
                aria-label="Threshold"
            />
        );
        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Threshold' }));
        fireEvent.change(screen.getByRole('textbox'), { target: { value: '-30' } });
        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
        fireEvent.blur(screen.getByRole('slider', { name: 'Threshold' }));
        expect(onValueChange).toHaveBeenCalledWith(-30);
        expect(onValueCommit.mock.calls).toEqual([[-30]]);
    });

    const typeInto = (value: number, typed: string) => {
        const onValueChange = vi.fn();
        const onValueCommit = vi.fn();
        render(
            <BipolarSlider
                value={value}
                onValueChange={onValueChange}
                onValueCommit={onValueCommit}
                min={-60}
                max={24}
                step={0.4}
                aria-label="Gain"
            />
        );
        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Gain' }));
        const box = screen.getByRole('textbox');
        fireEvent.change(box, { target: { value: typed } });
        fireEvent.keyDown(box, { key: 'Enter' });
        return { changes: onValueChange.mock.calls, commits: onValueCommit.mock.calls };
    };

    it.each([-6, -18, 0])('opens its typing box on the value %s itself, without float noise', (value) => {
        render(<BipolarSlider value={value} onValueChange={vi.fn()} min={-60} max={24} step={0.4} />);

        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Bipolar value' }));

        expect(screen.getByRole('textbox')).toHaveValue(String(value));
    });

    it.each([
        { typed: '-6', written: -6 },
        { typed: ' \u22126 ', written: -6 },
        { typed: '-6.25', written: -6.25 },
        { typed: '0', written: 0 },
        { typed: '-90', written: -60 },
        { typed: '100', written: 24 },
    ])('writes exactly $written once for a typed "$typed"', ({ typed, written }) => {
        const { changes, commits } = typeInto(-20, typed);

        expect(changes).toEqual([[written]]);
        expect(commits).toEqual([[written]]);
    });

    it.each(['', '   ', 'loud'])('writes nothing for %j', (typed) => {
        const { changes, commits } = typeInto(-20, typed);

        expect(changes).toEqual([]);
        expect(commits).toEqual([]);
    });

    it('takes a typed value on a range of no width', () => {
        const onValueCommit = vi.fn();
        render(<BipolarSlider value={0} onValueChange={vi.fn()} onValueCommit={onValueCommit} min={0} max={0} />);
        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Bipolar value' }));
        fireEvent.change(screen.getByRole('textbox'), { target: { value: '5' } });

        fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });

        expect(onValueCommit.mock.calls).toEqual([[0]]);
    });

    it('settles a keyboard edit once before a later blur', () => {
        const onValueCommit = vi.fn();
        render(<BipolarSlider value={0} onValueChange={vi.fn()} onValueCommit={onValueCommit} min={-1} max={1} />);
        const slider = screen.getByRole('slider', { name: 'Bipolar value' });
        fireEvent.keyDown(slider, { key: 'ArrowRight' });
        fireEvent.blur(slider);
        expect(onValueCommit).toHaveBeenCalledTimes(1);
        expect(onValueCommit).toHaveBeenCalledWith(expect.any(Number));
    });

    it('commits the End key value before blur and does not commit it again on unmount', () => {
        const onValueChange = vi.fn();
        const onValueCommit = vi.fn();
        const view = render(
            <BipolarSlider
                value={-20}
                onValueChange={onValueChange}
                onValueCommit={onValueCommit}
                min={-60}
                max={0}
                aria-label="Threshold"
            />
        );
        const slider = screen.getByRole('slider', { name: 'Threshold' });

        fireEvent.keyDown(slider, { key: 'End' });
        expect(onValueChange).toHaveBeenCalledWith(0);
        expect(onValueCommit.mock.calls).toEqual([[0]]);

        fireEvent.blur(slider);
        view.unmount();
        expect(onValueCommit.mock.calls).toEqual([[0]]);
    });

    it.each(['metaKey', 'ctrlKey'])('commits a %s reset once without a later ghost commit', (modifier) => {
        const onValueChange = vi.fn();
        const onValueCommit = vi.fn();
        render(
            <BipolarSlider value={0.5} onValueChange={onValueChange} onValueCommit={onValueCommit} min={-1} max={1} />
        );
        const slider = screen.getByRole('slider', { name: 'Bipolar value' });
        fireEvent.pointerDown(slider, { pointerId: 1, [modifier]: true });
        fireEvent.blur(slider);
        fireEvent.blur(window);
        expect(onValueChange.mock.calls).toEqual([[0]]);
        expect(onValueCommit.mock.calls).toEqual([[0]]);
    });

    it.each([
        { press: 'a Ctrl press on a Mac', platform: 'MacIntel', init: { button: 0, ctrlKey: true } },
        { press: 'a secondary press with Cmd', platform: 'MacIntel', init: { button: 2, metaKey: true } },
        { press: 'a secondary press with Ctrl', platform: 'Win32', init: { button: 2, ctrlKey: true } },
    ])('leaves the value alone on $press', ({ platform, init }) => {
        const platformSpy = vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue(platform);
        onTestFinished(() => platformSpy.mockRestore());
        const onValueChange = vi.fn();
        const onValueCommit = vi.fn();
        render(
            <BipolarSlider value={0.5} onValueChange={onValueChange} onValueCommit={onValueCommit} min={-1} max={1} />
        );
        const slider = screen.getByRole('slider', { name: 'Bipolar value' });

        expect(fireEvent.pointerDown(slider, { pointerId: 1, ...init })).toBe(false);
        fireEvent.pointerUp(slider, { pointerId: 1 });

        expect(onValueChange).not.toHaveBeenCalled();
        expect(onValueCommit).not.toHaveBeenCalled();
    });

    it.each(['metaKey', 'ctrlKey'])('leaves a %s press inside the typed-value box to the box', (modifier) => {
        const onValueChange = vi.fn();
        const onValueCommit = vi.fn();
        render(
            <BipolarSlider value={0.5} onValueChange={onValueChange} onValueCommit={onValueCommit} min={-1} max={1} />
        );
        fireEvent.doubleClick(screen.getByRole('slider', { name: 'Bipolar value' }));
        const box = screen.getByRole('textbox');

        fireEvent.pointerDown(box, { pointerId: 1, [modifier]: true });

        expect(onValueChange).not.toHaveBeenCalled();
        expect(onValueCommit).not.toHaveBeenCalled();
        expect(screen.getByRole('textbox')).toBe(box);
    });

    it('previews the End callback value before settling a held pointer edit', () => {
        const calls: [string, number][] = [];
        const view = render(
            <BipolarSlider
                value={-20}
                onValueChange={(value) => calls.push(['change', value])}
                onValueCommit={(value) => calls.push(['commit', value])}
                min={-60}
                max={0}
                aria-label="Threshold"
            />
        );
        const slider = screen.getByRole('slider', { name: 'Threshold' });
        const root = slider.closest('[data-slot="slider"]');
        if (!(root instanceof HTMLElement)) {
            throw new TypeError('Missing Slider root');
        }
        Object.defineProperties(root, {
            setPointerCapture: { configurable: true, value: vi.fn() },
            releasePointerCapture: { configurable: true, value: vi.fn() },
            hasPointerCapture: { configurable: true, value: () => true },
        });
        vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({
            x: 0,
            y: 0,
            top: 0,
            bottom: 20,
            left: 0,
            right: 100,
            width: 100,
            height: 20,
            toJSON: () => ({}),
        });
        fireEvent.pointerDown(root, { button: 0, pointerId: 2, clientX: 40, clientY: 10 });
        fireEvent.pointerMove(root, { pointerId: 2, clientX: 20, clientY: 10 });
        expect(calls).toEqual([
            ['change', -36],
            ['change', -48],
        ]);

        fireEvent.keyDown(slider, { key: 'End' });
        expect(calls).toEqual([
            ['change', -36],
            ['change', -48],
            ['change', 0],
            ['commit', 0],
        ]);
        fireEvent.pointerUp(root, { pointerId: 2 });
        fireEvent.blur(slider);
        view.unmount();
        expect(calls).toEqual([
            ['change', -36],
            ['change', -48],
            ['change', 0],
            ['commit', 0],
        ]);
    });

    it.each(['pointerCancel', 'lostPointerCapture', 'windowBlur', 'unmount'])(
        'settles the latest pointer sample once on %s',
        (finish) => {
            const onValueCommit = vi.fn();
            const view = render(
                <BipolarSlider value={0} onValueChange={vi.fn()} onValueCommit={onValueCommit} min={-1} max={1} />
            );
            const root = screen.getByRole('slider', { name: 'Bipolar value' }).closest('[data-slot="slider"]');
            if (!(root instanceof HTMLElement)) {
                throw new TypeError('Missing Slider root');
            }
            Object.defineProperties(root, {
                setPointerCapture: { configurable: true, value: vi.fn() },
                releasePointerCapture: { configurable: true, value: vi.fn() },
                hasPointerCapture: { configurable: true, value: () => true },
            });
            vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({
                x: 0,
                y: 0,
                top: 0,
                bottom: 20,
                left: 0,
                right: 100,
                width: 100,
                height: 20,
                toJSON: () => ({}),
            });
            fireEvent.pointerDown(root, { pointerId: 1, button: 0, clientX: 40, clientY: 10 });
            fireEvent.pointerMove(root, { pointerId: 1, clientX: 80, clientY: 10 });
            if (finish === 'pointerCancel') {
                fireEvent.pointerCancel(root, { pointerId: 1 });
            } else if (finish === 'lostPointerCapture') {
                fireEvent.lostPointerCapture(root, { pointerId: 1 });
            } else if (finish === 'windowBlur') {
                fireEvent.blur(window);
            } else {
                view.unmount();
            }
            fireEvent.pointerUp(root, { pointerId: 1 });
            expect(onValueCommit).toHaveBeenCalledTimes(1);
            expect(onValueCommit.mock.calls[0]![0]).toBeCloseTo(0.6);
        }
    );

    it('uses an explicit accessible name when no visual label is provided', () => {
        render(
            <BipolarSlider value={0.5} onValueChange={vi.fn()} min={0} max={1} step={0.01} aria-label="Output gain" />
        );

        expect(screen.getByRole('slider', { name: 'Output gain' })).toBeInTheDocument();
    });

    it('exposes domain value text on the thumb while keeping the position normalized', () => {
        render(
            <BipolarSlider
                value={-30}
                onValueChange={vi.fn()}
                min={-60}
                max={0}
                aria-label="Threshold"
                aria-valuetext="-30.0 dB"
            />
        );

        const thumb = screen.getByRole('slider', { name: 'Threshold' });
        expect(thumb).toHaveAttribute('aria-valuenow', '50');
        expect(thumb).toHaveAttribute('aria-valuetext', '-30.0 dB');
    });

    it('should show label and formatted value when label is set', () => {
        const onValueChange = vi.fn();
        render(
            <BipolarSlider
                label="Width"
                value={0}
                onValueChange={onValueChange}
                min={-1}
                max={1}
                formatValue={(v) => v.toFixed(2)}
            />
        );
        expect(screen.getByText('Width')).toBeInTheDocument();
        expect(screen.getByText('0.00')).toBeInTheDocument();
    });

    it('should reset value on meta+pointer down on track wrapper', () => {
        const onValueChange = vi.fn();
        render(<BipolarSlider value={0.5} onValueChange={onValueChange} min={-1} max={1} defaultValue={0} />);
        const wrapper = screen.getByRole('slider', { name: 'Bipolar value' }).parentElement?.parentElement;
        expect(wrapper).not.toBeNull();
        fireEvent.pointerDown(wrapper as HTMLElement, { pointerId: 1, metaKey: true });
        expect(onValueChange).toHaveBeenCalledWith(0);
    });

    it('should reset value on ctrl+pointer down on track wrapper', () => {
        const onValueChange = vi.fn();
        render(<BipolarSlider value={0.5} onValueChange={onValueChange} min={-1} max={1} defaultValue={0} />);
        const wrapper = screen.getByRole('slider', { name: 'Bipolar value' }).parentElement?.parentElement;
        expect(wrapper).not.toBeNull();
        fireEvent.pointerDown(wrapper as HTMLElement, { pointerId: 1, ctrlKey: true });
        expect(onValueChange).toHaveBeenCalledWith(0);
    });

    it('should render without label and show centered readout', () => {
        const onValueChange = vi.fn();
        render(<BipolarSlider value={0.2} onValueChange={onValueChange} min={-1} max={1} />);
        expect(screen.queryByText('Width')).not.toBeInTheDocument();
        expect(screen.getByText('0.2')).toBeInTheDocument();
    });

    it('should use fallback step when step is not positive', () => {
        const onValueChange = vi.fn();
        const { container } = render(
            <BipolarSlider value={0} onValueChange={onValueChange} min={-1} max={1} step={0} />
        );
        expect(container.querySelector('[data-slot="slider"]')).toBeInTheDocument();
    });

    it('should normalize to center when min equals max', () => {
        const onValueChange = vi.fn();
        render(<BipolarSlider value={0} onValueChange={onValueChange} min={0} max={0} />);
        expect(screen.getByRole('slider', { name: 'Bipolar value' })).toBeInTheDocument();
    });
});
