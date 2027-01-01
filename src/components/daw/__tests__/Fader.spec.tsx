import { createRef } from 'react';

import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';

import { FADER_MAX_GAIN, faderValueToPosition } from '#/utils/audioLevelLaw';

import { type DrivenValueHandle } from '../drivenValueHandle';
import { Fader } from '../Fader';

describe('Fader', () => {
    let getBoundingClientRectSpy: MockInstance;

    beforeEach(() => {
        getBoundingClientRectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
            x: 0,
            y: 0,
            width: 40,
            height: 100,
            top: 0,
            left: 0,
            right: 40,
            bottom: 100,
            toJSON: (): void => {},
        });
    });

    afterEach(() => {
        getBoundingClientRectSpy.mockRestore();
    });

    it('should reset to default on double click', () => {
        const onChange = vi.fn();
        const { container } = render(<Fader value={-10} onChange={onChange} defaultValue={0} min={-70} max={6} />);
        const root = container.firstChild as HTMLElement;
        fireEvent.doubleClick(root);
        expect(onChange).toHaveBeenCalledWith(0, false);
    });

    it('should render dB scale when showScale is true', () => {
        render(<Fader value={0} onChange={vi.fn()} showScale />);
        expect(screen.getByText('+6')).toBeInTheDocument();
        expect(screen.getAllByText('0').length).toBeGreaterThan(0);
    });

    it('should jump to value when pointer down hits track outside cap', () => {
        const onChange = vi.fn();
        const { container } = render(<Fader value={-70} onChange={onChange} min={-70} max={6} height={100} />);
        const root = container.firstChild as HTMLElement;
        fireEvent.pointerDown(root, {
            button: 0,
            pointerId: 1,
            clientY: 50,
            clientX: 20,
            bubbles: true,
        });
        expect(onChange).toHaveBeenCalled();
    });

    it('maps track clicks through the gain taper with unity at 70 percent', () => {
        const onChange = vi.fn();
        const { container } = render(
            <Fader value={0.8} onChange={onChange} min={0} max={FADER_MAX_GAIN} valueScale="gain" height={100} />
        );
        fireEvent.pointerDown(container.firstChild as HTMLElement, { button: 0, pointerId: 19, clientY: 30 });
        expect(onChange).toHaveBeenNthCalledWith(1, expect.closeTo(1, 10), true);
    });

    it('applies the same mapped travel to the cap, unity marker, and decibel scale ticks', () => {
        const { container } = render(
            <Fader
                value={1}
                onChange={vi.fn()}
                min={0}
                max={FADER_MAX_GAIN}
                valueScale="gain"
                unityValue={1}
                showScale
                height={100}
            />
        );
        const cap = container.querySelector('[data-role="fader-cap"]') as HTMLElement;
        const unity = container.querySelector('[data-role="fader-unity"]') as HTMLElement;
        expect(cap.style.bottom).toBe('calc(70% - 20px)');
        expect(unity.style.bottom).toBe('70%');
        const zeroDbTick = container.querySelector('[data-role="fader-scale-tick-0"]') as HTMLElement;
        expect(zeroDbTick.style.bottom).toBe('70%');
    });

    it('puts a slot mark where the travel reaches its level', () => {
        const { container } = render(
            <Fader value={1} onChange={vi.fn()} min={0} max={FADER_MAX_GAIN} valueScale="gain" height={100} />
        );
        const mark = container.querySelector('[data-role="fader-scale-mark--12"]') as HTMLElement;
        const minusTwelveDecibels = 10 ** (-12 / 20);

        expect(Number.parseFloat(mark.style.bottom)).toBeCloseTo(
            faderValueToPosition(minusTwelveDecibels, 0, FADER_MAX_GAIN, 'gain') * 100,
            6
        );
    });

    it('centres the cap in its box, which is centred on the value', () => {
        render(<Fader value={0} onChange={vi.fn()} height={100} />);
        const box = screen.getByRole('slider').querySelector('[data-role="fader-cap"]');

        expect(box).toHaveClass('flex', 'items-center', 'justify-center');
    });

    it('keeps half a cap of room past each end of the travel, so the cap covers no neighbour', () => {
        render(<Fader value={0} onChange={vi.fn()} height={100} />);
        const face = screen.getByRole('slider').querySelector('[data-role="fader-cap"] > div');

        // The cap is 28px high and centred on the value, so it stands 14px past each end.
        expect(face).toHaveClass('h-7');
        expect(screen.getByRole('slider')).toHaveClass('my-[14px]');
    });

    it("draws the cap's line as a fill in forced colours, which drop gradients", () => {
        render(<Fader value={0} onChange={vi.fn()} height={100} />);

        expect(screen.getByRole('slider').querySelector('[data-role="fader-cap"] > div')).toHaveClass(
            'relative',
            'forced-colors:bg-[Canvas]',
            'forced-colors:after:absolute',
            'forced-colors:after:inset-x-0',
            'forced-colors:after:h-px',
            'forced-colors:after:bg-[CanvasText]'
        );
    });

    it('keeps the whole height as travel, the room lying outside it', () => {
        const { container } = render(<Fader value={0} onChange={vi.fn()} height={100} />);
        const slider = screen.getByRole('slider');

        expect(slider.style.height).toBe('100px');
        expect(slider.className).not.toMatch(/(^|\s)p[ytb]?-/u);
        expect(container.querySelector('[data-role="fader-track"]')).toHaveClass('top-0', 'bottom-0');
    });

    it('drags through mapped travel in normal and Shift fine mode, then settles exactly once', () => {
        const onChange = vi.fn();
        const { container } = render(
            <Fader
                value={1}
                onChange={onChange}
                min={0}
                max={FADER_MAX_GAIN}
                valueScale="gain"
                step={0.01}
                fineStep={0.001}
                height={100}
            />
        );
        const slider = container.firstChild as HTMLElement;
        const cap = slider.querySelector('[data-role="fader-cap"]') as HTMLElement;
        fireEvent.pointerDown(cap, { button: 0, pointerId: 20, clientY: 30 });
        fireEvent.pointerMove(slider, { pointerId: 20, clientY: 20 });
        fireEvent.pointerUp(slider, { pointerId: 20 });
        expect(onChange).toHaveBeenCalledTimes(2);
        const [normalValue, normalTransient] = onChange.mock.calls[0] as [number, boolean];
        expect(normalTransient).toBe(true);
        expect(faderValueToPosition(normalValue, 0, FADER_MAX_GAIN, 'gain')).toBeCloseTo(0.8, 2);
        expect(onChange.mock.calls[1]).toEqual([normalValue, false]);

        onChange.mockClear();
        fireEvent.pointerDown(cap, { button: 0, pointerId: 21, clientY: 30 });
        fireEvent.pointerMove(slider, { pointerId: 21, clientY: 20, shiftKey: true });
        fireEvent.pointerUp(slider, { pointerId: 21 });
        expect(onChange).toHaveBeenCalledTimes(2);
        const [fineValue, fineTransient] = onChange.mock.calls[0] as [number, boolean];
        expect(fineTransient).toBe(true);
        expect(faderValueToPosition(fineValue, 0, FADER_MAX_GAIN, 'gain')).toBeCloseTo(0.71, 2);
        expect(onChange.mock.calls[1]).toEqual([fineValue, false]);
    });

    const trackHeight = (height: number): void => {
        getBoundingClientRectSpy.mockReturnValue(new DOMRect(0, 0, 40, height));
    };
    const dragCapUp = (onChange: (value: number) => void, distance: number): void => {
        const { container, unmount } = render(
            <Fader value={0} onChange={onChange} min={0} max={100} step={1} height="fill" />
        );
        const slider = container.firstChild as HTMLElement;
        const cap = slider.querySelector('[data-role="fader-cap"]') as HTMLElement;
        fireEvent.pointerDown(cap, { button: 0, pointerId: 30, clientY: 300 });
        fireEvent.pointerMove(slider, { pointerId: 30, clientY: 300 - distance });
        unmount();
    };

    it.each([100, 200])('moves half the range for a drag of half a filled track %ipx high', (height) => {
        trackHeight(height);
        const onChange = vi.fn();

        dragCapUp(onChange, height / 2);

        expect(onChange).toHaveBeenNthCalledWith(1, 50, true);
    });

    it('reads a filled track again at each move, so a resize during a drag counts', () => {
        trackHeight(100);
        const onChange = vi.fn();
        const { container } = render(<Fader value={0} onChange={onChange} min={0} max={100} step={1} height="fill" />);
        const slider = screen.getByRole('slider');
        const cap = container.querySelector('[data-role="fader-cap"]') as HTMLElement;
        fireEvent.pointerDown(cap, { button: 0, pointerId: 31, clientY: 300 });

        trackHeight(200);
        fireEvent.pointerMove(slider, { pointerId: 31, clientY: 250 });

        expect(onChange).toHaveBeenLastCalledWith(25, true);
    });

    it('continues from where the drag stands when the travel shrinks under it', () => {
        trackHeight(200);
        const onChange = vi.fn();
        const { container } = render(<Fader value={0} onChange={onChange} min={0} max={100} step={1} height="fill" />);
        const slider = screen.getByRole('slider');
        const cap = container.querySelector('[data-role="fader-cap"]') as HTMLElement;
        fireEvent.pointerDown(cap, { button: 0, pointerId: 32, clientY: 300 });
        fireEvent.pointerMove(slider, { pointerId: 32, clientY: 280 });
        expect(onChange).toHaveBeenLastCalledWith(10, true);

        trackHeight(42);
        fireEvent.pointerMove(slider, { pointerId: 32, clientY: 280 });
        expect(onChange).toHaveBeenLastCalledWith(10, true);

        fireEvent.pointerMove(slider, { pointerId: 32, clientY: 259 });
        expect(onChange).toHaveBeenLastCalledWith(60, true);
    });

    it('writes nothing while a filled track has no height', () => {
        trackHeight(0);
        const onChange = vi.fn();

        dragCapUp(onChange, 50);

        expect(onChange).not.toHaveBeenCalled();
    });

    it('should ignore non-left pointer down', () => {
        const onChange = vi.fn();
        const { container } = render(<Fader value={0} onChange={onChange} min={-70} max={6} />);
        const root = container.firstChild as HTMLElement;
        fireEvent.pointerDown(root, { button: 2, pointerId: 1, clientY: 0 });
        fireEvent.pointerMove(root, { pointerId: 1, clientY: 10 });
        expect(onChange).not.toHaveBeenCalled();
    });

    it('should drag from cap and apply shift fine mode', () => {
        const onChange = vi.fn();
        const { container } = render(<Fader value={0} onChange={onChange} min={-70} max={6} fineStep={0.1} />);
        const root = container.firstChild as HTMLElement;
        const cap = root.querySelector('[data-role="fader-cap"]') as HTMLElement;
        fireEvent.pointerDown(cap, { button: 0, pointerId: 2, clientY: 100, clientX: 0 });
        fireEvent.pointerMove(root, { pointerId: 2, clientY: 90, shiftKey: true });
        fireEvent.pointerUp(root, { pointerId: 2 });
        expect(onChange).toHaveBeenCalled();
    });

    it('should snap toward default when bipolar near center', () => {
        const onChange = vi.fn();
        const { container } = render(
            <Fader value={0.1} onChange={onChange} bipolar defaultValue={0} min={-10} max={10} step={0.5} />
        );
        const root = container.firstChild as HTMLElement;
        const cap = root.querySelector('[data-role="fader-cap"]') as HTMLElement;
        fireEvent.pointerDown(cap, { button: 0, pointerId: 3, clientY: 50 });
        fireEvent.pointerMove(root, { pointerId: 3, clientY: 50.1 });
        fireEvent.pointerUp(root, { pointerId: 3 });
        expect(onChange).toHaveBeenCalled();
    });

    it('should use tone classes on cap groove when dragging', () => {
        const onChange = vi.fn();
        const { container } = render(<Fader value={0} onChange={onChange} min={-70} max={6} tone="amber" />);
        const root = container.firstChild as HTMLElement;
        const cap = root.querySelector('[data-role="fader-cap"]') as HTMLElement;
        fireEvent.pointerDown(cap, { button: 0, pointerId: 4, clientY: 40 });
        const grooves = cap.querySelectorAll('div');
        expect(grooves.length).toBeGreaterThan(0);
        fireEvent.pointerUp(root, { pointerId: 4 });
        expect(onChange).not.toHaveBeenCalled();
    });

    // The root was a bare div: no role, no value, no name, no focus.
    describe('assistive-technology contract (audit M-083)', () => {
        it('should expose the slider role carrying its value and bounds', () => {
            render(<Fader value={-10} onChange={vi.fn()} min={-70} max={6} />);
            const slider = screen.getByRole('slider');
            expect(slider).toHaveAttribute('aria-valuenow', '-10');
            expect(slider).toHaveAttribute('aria-valuemin', '-70');
            expect(slider).toHaveAttribute('aria-valuemax', '6');
            expect(slider).toHaveAttribute('aria-orientation', 'vertical');
        });

        it('should clamp the reported value into the declared bounds', () => {
            render(<Fader value={99} onChange={vi.fn()} min={-70} max={6} />);
            expect(screen.getByRole('slider')).toHaveAttribute('aria-valuenow', '6');
        });

        it('should take its accessible name from the aria-label prop', () => {
            render(<Fader value={0} onChange={vi.fn()} aria-label="Master gain" />);
            expect(screen.getByRole('slider', { name: 'Master gain' })).toHaveAttribute('aria-valuenow', '0');
        });

        it('should announce a unit-qualified value when a unit is supplied', () => {
            render(<Fader value={-10} onChange={vi.fn()} min={-70} max={6} unit="dB" />);
            expect(screen.getByRole('slider')).toHaveAttribute('aria-valuetext', '−10 dB');
        });

        it('announces truthful decibels for mapped amplitude while retaining the raw slider value', () => {
            render(
                <Fader
                    value={1}
                    onChange={vi.fn()}
                    min={0}
                    max={FADER_MAX_GAIN}
                    valueScale="gain"
                    aria-label="Track gain"
                />
            );
            const slider = screen.getByRole('slider', { name: 'Track gain' });
            expect(slider).toHaveAttribute('aria-valuenow', '1');
            expect(slider).toHaveAttribute('aria-valuetext', '0.0 dB');
        });

        it('announces silence as negative infinity for mapped amplitude', () => {
            render(<Fader value={0} onChange={vi.fn()} min={0} max={FADER_MAX_GAIN} valueScale="gain" />);
            expect(screen.getByRole('slider')).toHaveAttribute('aria-valuetext', '−∞ dB');
        });

        it('announces a mapped decibel value without changing its raw aria-valuenow', () => {
            render(<Fader value={-70} onChange={vi.fn()} min={-70} max={6} valueScale="decibels" />);
            const slider = screen.getByRole('slider');
            expect(slider).toHaveAttribute('aria-valuenow', '-70');
            expect(slider).toHaveAttribute('aria-valuetext', '−70.0 dB');
        });

        it('should omit aria-valuetext when no unit is supplied', () => {
            render(<Fader value={-10} onChange={vi.fn()} min={-70} max={6} />);
            expect(screen.getByRole('slider')).not.toHaveAttribute('aria-valuetext');
        });

        // The root is as wide as its caller makes it, which is often nothing, so the ring is the cap's.
        it('should draw the keyboard focus ring on the cap and only there', () => {
            const { container } = render(<Fader value={0} onChange={vi.fn()} />);
            const slider = screen.getByRole('slider');
            const face = container.querySelector('[data-role="fader-cap"] > div');

            expect(face).toHaveClass(
                'group-focus-visible:outline-1',
                'group-focus-visible:outline-offset-1',
                'group-focus-visible:outline-ring'
            );
            expect(slider).toHaveClass('group', 'outline-none');
            expect(slider.className).not.toContain('ring');
        });

        it('should be reachable by keyboard focus', () => {
            render(<Fader value={0} onChange={vi.fn()} />);
            const slider = screen.getByRole('slider');
            slider.focus();
            expect(document.activeElement).toBe(slider);
        });
    });

    // APG slider keys: arrows step, Home/End bound, PageUp/PageDown coarse.
    describe('keyboard control (audit M-083)', () => {
        const renderFader = (value: number): ReturnType<typeof vi.fn> => {
            const onChange = vi.fn();
            render(<Fader value={value} onChange={onChange} min={-70} max={6} step={0.5} fineStep={0.1} />);
            return onChange;
        };

        it('should raise the value by one step on ArrowUp', () => {
            const onChange = renderFader(-10);
            const slider = screen.getByRole('slider');
            fireEvent.keyDown(slider, { key: 'ArrowUp' });
            fireEvent.keyUp(slider, { key: 'ArrowUp' });
            expect(onChange).toHaveBeenCalledWith(-9.5, false);
        });

        it('should raise the value by one step on ArrowRight', () => {
            const onChange = renderFader(-10);
            const slider = screen.getByRole('slider');
            fireEvent.keyDown(slider, { key: 'ArrowRight' });
            fireEvent.keyUp(slider, { key: 'ArrowRight' });
            expect(onChange).toHaveBeenCalledWith(-9.5, false);
        });

        it('should lower the value by one step on ArrowDown', () => {
            const onChange = renderFader(-10);
            const slider = screen.getByRole('slider');
            fireEvent.keyDown(slider, { key: 'ArrowDown' });
            fireEvent.keyUp(slider, { key: 'ArrowDown' });
            expect(onChange).toHaveBeenCalledWith(-10.5, false);
        });

        it('should lower the value by one step on ArrowLeft', () => {
            const onChange = renderFader(-10);
            const slider = screen.getByRole('slider');
            fireEvent.keyDown(slider, { key: 'ArrowLeft' });
            fireEvent.keyUp(slider, { key: 'ArrowLeft' });
            expect(onChange).toHaveBeenCalledWith(-10.5, false);
        });

        it('should use the fine step while shift is held', () => {
            const onChange = renderFader(-10);
            const slider = screen.getByRole('slider');
            fireEvent.keyDown(slider, { key: 'ArrowUp', shiftKey: true });
            fireEvent.keyUp(slider, { key: 'ArrowUp', shiftKey: true });
            expect(onChange).toHaveBeenCalledWith(-9.9, false);
        });

        it('should jump to the minimum on Home and the maximum on End', () => {
            const onChange = renderFader(-10);
            const slider = screen.getByRole('slider');
            fireEvent.keyDown(slider, { key: 'Home' });
            fireEvent.keyUp(slider, { key: 'Home' });
            expect(onChange).toHaveBeenCalledWith(-70, false);
            fireEvent.keyDown(slider, { key: 'End' });
            fireEvent.keyUp(slider, { key: 'End' });
            expect(onChange).toHaveBeenCalledWith(6, false);
        });

        it('should move a coarse step on PageUp and PageDown', () => {
            const onUp = renderFader(-10);
            const sliderUp = screen.getByRole('slider');
            fireEvent.keyDown(sliderUp, { key: 'PageUp' });
            fireEvent.keyUp(sliderUp, { key: 'PageUp' });
            expect(onUp).toHaveBeenCalledWith(-5, false);

            cleanup();
            const onDown = renderFader(-10);
            const sliderDown = screen.getByRole('slider');
            fireEvent.keyDown(sliderDown, { key: 'PageDown' });
            fireEvent.keyUp(sliderDown, { key: 'PageDown' });
            expect(onDown).toHaveBeenCalledWith(-15, false);
        });

        it('should quantise a keyboard step onto the step grid without float residue', () => {
            const onChange = vi.fn();
            // `Math.round(5.1 / 0.1) * 0.1` is 5.1000000000000005 — invisible in the
            // readout, permanent in the project. The emitted value must be exactly 5.1.
            render(<Fader value={5} onChange={onChange} min={0} max={10} step={0.1} />);
            const slider = screen.getByRole('slider');
            fireEvent.keyDown(slider, { key: 'ArrowUp' });
            fireEvent.keyUp(slider, { key: 'ArrowUp' });
            expect(onChange).toHaveBeenCalledWith(5.1, false);
        });

        it('should not emit a change when already at the bound', () => {
            const onChange = renderFader(6);
            const slider = screen.getByRole('slider');
            fireEvent.keyDown(slider, { key: 'ArrowUp' });
            fireEvent.keyUp(slider, { key: 'ArrowUp' });
            expect(onChange).not.toHaveBeenCalled();
        });

        it('should ignore keys outside the slider contract', () => {
            const onChange = renderFader(-10);
            fireEvent.keyDown(screen.getByRole('slider'), { key: 'a' });
            expect(onChange).not.toHaveBeenCalled();
        });
    });

    describe('motorized driven automation', () => {
        it('moves the cap rail via translate3d, marks the set value, and keeps aria on the set value', () => {
            const drivenRef = createRef<DrivenValueHandle>();
            const { container } = render(
                <Fader value={20} onChange={vi.fn()} min={0} max={100} height={100} drivenValueRef={drivenRef} />
            );
            const slider = screen.getByRole('slider');
            const capRail = container.querySelector<HTMLElement>('[data-role="fader-cap-rail"]')!;
            const baseMark = container.querySelector<HTMLElement>('[data-role="fader-driven"]')!;

            expect(capRail.style.getPropertyValue('--fader-driven-transform')).toBe('');
            expect(baseMark).not.toBeVisible();

            drivenRef.current?.show(80);

            expect(capRail.style.getPropertyValue('--fader-driven-transform')).toBe('translate3d(0, -60%, 0)');
            expect(baseMark).toBeVisible();
            expect(baseMark.style.bottom).toBe('20%');
            expect(slider).toHaveAttribute('aria-valuenow', '20');

            drivenRef.current?.show(null);

            expect(capRail.style.getPropertyValue('--fader-driven-transform')).toBe('');
            expect(baseMark).not.toBeVisible();
        });

        it('starts cap drags from the live driven value, follows the hand, and springs back on release', () => {
            const drivenRef = createRef<DrivenValueHandle>();
            const onChange = vi.fn();
            const { container } = render(
                <Fader value={20} onChange={onChange} min={0} max={100} step={1} height={100} drivenValueRef={drivenRef} />
            );
            const slider = screen.getByRole('slider');
            const capRail = container.querySelector<HTMLElement>('[data-role="fader-cap-rail"]')!;
            const cap = container.querySelector<HTMLElement>('[data-role="fader-cap"]')!;
            const baseMark = container.querySelector<HTMLElement>('[data-role="fader-driven"]')!;

            drivenRef.current?.show(80);
            expect(capRail.style.getPropertyValue('--fader-driven-transform')).toBe('translate3d(0, -60%, 0)');

            // Grabbing the cap keeps it at the driven value before any drag movement.
            fireEvent.pointerDown(cap, { button: 0, pointerId: 1, clientY: 50 });
            expect(onChange).not.toHaveBeenCalled();
            expect(capRail.style.getPropertyValue('--fader-driven-transform')).toBe('translate3d(0, -60%, 0)');

            // Moving 10px up on a 100px track adds 10 from the live driven value 80 -> 90.
            fireEvent.pointerMove(slider, { pointerId: 1, clientY: 40 });
            expect(onChange).toHaveBeenCalledWith(90, true);
            expect(capRail.style.getPropertyValue('--fader-driven-transform')).toBe('');
            expect(baseMark).not.toBeVisible();

            fireEvent.pointerUp(slider, { pointerId: 1 });
            expect(onChange).toHaveBeenLastCalledWith(90, false);
            expect(capRail.style.getPropertyValue('--fader-driven-transform')).toBe('translate3d(0, -60%, 0)');
            expect(baseMark).toBeVisible();
        });

        it('keeps the cap at the driven value and emits nothing on a bare cap click', () => {
            const drivenRef = createRef<DrivenValueHandle>();
            const onChange = vi.fn();
            const { container } = render(
                <Fader value={20} onChange={onChange} min={0} max={100} height={100} drivenValueRef={drivenRef} />
            );
            const slider = screen.getByRole('slider');
            const capRail = container.querySelector<HTMLElement>('[data-role="fader-cap-rail"]')!;
            const cap = container.querySelector<HTMLElement>('[data-role="fader-cap"]')!;
            const baseMark = container.querySelector<HTMLElement>('[data-role="fader-driven"]')!;

            drivenRef.current?.show(80);
            fireEvent.pointerDown(cap, { button: 0, pointerId: 1, clientY: 50 });
            fireEvent.pointerUp(slider, { pointerId: 1 });

            expect(onChange).not.toHaveBeenCalled();
            expect(capRail.style.getPropertyValue('--fader-driven-transform')).toBe('translate3d(0, -60%, 0)');
            expect(baseMark).toBeVisible();
        });

        it('continues moving the cap rail under prefers-reduced-motion: reduce', () => {
            const matchMediaSpy = vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
                matches: query === '(prefers-reduced-motion: reduce)',
                media: query,
                onchange: null,
                addListener: vi.fn(),
                removeListener: vi.fn(),
                addEventListener: vi.fn(),
                removeEventListener: vi.fn(),
                dispatchEvent: vi.fn(),
            }));
            try {
                const drivenRef = createRef<DrivenValueHandle>();
                const { container } = render(
                    <Fader value={20} onChange={vi.fn()} min={0} max={100} height={100} drivenValueRef={drivenRef} />
                );
                const capRail = container.querySelector<HTMLElement>('[data-role="fader-cap-rail"]')!;

                drivenRef.current?.show(80);

                expect(capRail.style.getPropertyValue('--fader-driven-transform')).toBe('translate3d(0, -60%, 0)');
                expect(capRail.className).not.toContain('motion-reduce');
                expect(capRail.className).not.toContain('transition');
            } finally {
                matchMediaSpy.mockRestore();
            }
        });
    });

    describe('keyboard gesture lifecycle', () => {
        it('emits one transient and one commit for a single tap', () => {
            const onChange = vi.fn();
            render(<Fader value={0} onChange={onChange} min={-70} max={6} step={0.5} />);
            const slider = screen.getByRole('slider');

            fireEvent.keyDown(slider, { key: 'ArrowUp' });
            expect(onChange.mock.calls).toEqual([[0.5, true]]);

            fireEvent.keyUp(slider, { key: 'ArrowUp' });
            expect(onChange.mock.calls).toEqual([
                [0.5, true],
                [0.5, false],
            ]);
        });

        it('commits two separate taps as two separate settles', () => {
            const onChange = vi.fn();
            render(<Fader value={0} onChange={onChange} min={-70} max={6} step={0.5} />);
            const slider = screen.getByRole('slider');

            fireEvent.keyDown(slider, { key: 'ArrowUp' });
            fireEvent.keyUp(slider, { key: 'ArrowUp' });
            fireEvent.keyDown(slider, { key: 'ArrowUp' });
            fireEvent.keyUp(slider, { key: 'ArrowUp' });

            expect(onChange.mock.calls).toEqual([
                [0.5, true],
                [0.5, false],
                [1, true],
                [1, false],
            ]);
        });

        it('coalesces an initial press and 10 repeats into 11 transients and 1 commit on release', () => {
            const onChange = vi.fn();
            render(<Fader value={0} onChange={onChange} min={-70} max={6} step={0.5} />);
            const slider = screen.getByRole('slider');

            fireEvent.keyDown(slider, { key: 'ArrowDown' });
            for (let i = 0; i < 10; i++) {
                fireEvent.keyDown(slider, { key: 'ArrowDown', repeat: true });
            }

            expect(onChange.mock.calls.filter(([, isTransient]) => isTransient === true)).toHaveLength(11);
            expect(onChange.mock.calls.filter(([, isTransient]) => isTransient === false)).toHaveLength(0);

            fireEvent.keyUp(slider, { key: 'ArrowDown' });

            expect(onChange.mock.calls.filter(([, isTransient]) => isTransient === true)).toHaveLength(11);
            expect(onChange.mock.calls.filter(([, isTransient]) => isTransient === false)).toEqual([[-5.5, false]]);
        });

        it('keeps one gesture open across overlapping direction keys until all held keys release', () => {
            const onChange = vi.fn();
            render(<Fader value={0} onChange={onChange} min={-70} max={6} step={0.5} />);
            const slider = screen.getByRole('slider');

            fireEvent.keyDown(slider, { key: 'ArrowUp' });
            fireEvent.keyDown(slider, { key: 'ArrowDown' });
            fireEvent.keyUp(slider, { key: 'ArrowUp' });

            expect(onChange.mock.calls.filter(([, isTransient]) => isTransient === false)).toHaveLength(0);

            fireEvent.keyUp(slider, { key: 'ArrowDown' });

            expect(onChange.mock.calls).toEqual([
                [0.5, true],
                [0, true],
                [0, false],
            ]);
        });

        it('does not finalize when Shift is pressed or released mid-hold', () => {
            const onChange = vi.fn();
            render(<Fader value={0} onChange={onChange} min={-70} max={6} step={0.5} fineStep={0.1} />);
            const slider = screen.getByRole('slider');

            fireEvent.keyDown(slider, { key: 'ArrowUp' });
            fireEvent.keyDown(slider, { key: 'Shift' });
            fireEvent.keyDown(slider, { key: 'ArrowUp', shiftKey: true, repeat: true });
            fireEvent.keyUp(slider, { key: 'Shift' });
            fireEvent.keyDown(slider, { key: 'ArrowUp', repeat: true });

            expect(onChange.mock.calls.filter(([, isTransient]) => isTransient === false)).toHaveLength(0);

            fireEvent.keyUp(slider, { key: 'ArrowUp' });

            expect(onChange.mock.calls).toEqual([
                [0.5, true],
                [0.6, true],
                [1, true],
                [1, false],
            ]);
        });

        it.each([
            ['blur', (slider: HTMLElement) => fireEvent.blur(slider)],
            ['window blur', () => fireEvent(window, new Event('blur'))],
            [
                'visibilitychange hidden',
                () => {
                    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
                    fireEvent(document, new Event('visibilitychange'));
                    visibility.mockRestore();
                },
            ],
        ])('finalizes a held keyboard gesture once on %s', (_source, interrupt) => {
            const onChange = vi.fn();
            render(<Fader value={0} onChange={onChange} min={-70} max={6} step={0.5} />);
            const slider = screen.getByRole('slider');

            fireEvent.keyDown(slider, { key: 'ArrowUp' });
            fireEvent.keyDown(slider, { key: 'ArrowUp', repeat: true });
            interrupt(slider);
            fireEvent.keyUp(slider, { key: 'ArrowUp' });

            expect(onChange.mock.calls).toEqual([
                [0.5, true],
                [1, true],
                [1, false],
            ]);
        });

        it('finalizes a held keyboard gesture once on unmount', () => {
            const onChange = vi.fn();
            const { unmount } = render(<Fader value={0} onChange={onChange} min={-70} max={6} step={0.5} />);
            const slider = screen.getByRole('slider');

            fireEvent.keyDown(slider, { key: 'ArrowUp' });
            fireEvent.keyDown(slider, { key: 'ArrowUp', repeat: true });
            unmount();

            expect(onChange.mock.calls).toEqual([
                [0.5, true],
                [1, true],
                [1, false],
            ]);
        });

        it.each([
            ['Cmd+Z', { key: 'z', metaKey: true }],
            ['Tab', { key: 'Tab' }],
            ['Escape', { key: 'Escape' }],
        ])('finalizes synchronously on %s and ignores any stray repeat afterwards', (_label, keyInit) => {
            const onChange = vi.fn();
            render(<Fader value={0} onChange={onChange} min={-70} max={6} step={0.5} />);
            const slider = screen.getByRole('slider');

            fireEvent.keyDown(slider, { key: 'ArrowUp' });
            fireEvent.keyDown(slider, { key: 'ArrowUp', repeat: true });
            fireEvent.keyDown(slider, keyInit);

            expect(onChange.mock.calls).toEqual([
                [0.5, true],
                [1, true],
                [1, false],
            ]);

            fireEvent.keyDown(slider, { key: 'ArrowUp', repeat: true });
            fireEvent.keyUp(slider, { key: 'ArrowUp' });

            expect(onChange).toHaveBeenCalledTimes(3);
        });

        it('finalizes an un-released same key when a second non-repeat press arrives', () => {
            const onChange = vi.fn();
            render(<Fader value={0} onChange={onChange} min={-70} max={6} step={0.5} />);
            const slider = screen.getByRole('slider');

            fireEvent.keyDown(slider, { key: 'ArrowUp' });
            fireEvent.keyDown(slider, { key: 'ArrowUp', repeat: false });
            fireEvent.keyUp(slider, { key: 'ArrowUp' });

            expect(onChange.mock.calls).toEqual([
                [0.5, true],
                [0.5, false],
                [1, true],
                [1, false],
            ]);
        });

        it('re-seeds from the prop when an idle render follows a clamped edit', () => {
            const onChange = vi.fn();
            const { rerender } = render(<Fader value={-6} onChange={onChange} min={-60} max={0} step={0.5} />);
            const slider = screen.getByRole('slider');

            fireEvent.keyDown(slider, { key: 'ArrowUp' });
            fireEvent.keyUp(slider, { key: 'ArrowUp' });
            expect(onChange).toHaveBeenNthCalledWith(1, -5.5, true);
            expect(onChange).toHaveBeenNthCalledWith(2, -5.5, false);

            rerender(<Fader value={-6} onChange={onChange} min={-60} max={0} step={0.5} unit="dB" />);
            fireEvent.keyDown(slider, { key: 'ArrowUp' });
            fireEvent.keyUp(slider, { key: 'ArrowUp' });
            expect(onChange).toHaveBeenNthCalledWith(3, -5.5, true);
            expect(onChange).toHaveBeenNthCalledWith(4, -5.5, false);
        });

        it('starts a pointer drag from the settled keyboard value when started before a re-render', () => {
            const onChange = vi.fn();
            render(<Fader value={0} onChange={onChange} min={-70} max={6} step={1} height={76} />);
            const slider = screen.getByRole('slider');
            const cap = slider.querySelector('[data-role="fader-cap"]') as HTMLElement;

            fireEvent.keyDown(slider, { key: 'ArrowUp' });
            fireEvent.pointerDown(cap, { button: 0, pointerId: 1, clientY: 50 });
            fireEvent.pointerMove(slider, { pointerId: 1, clientY: 45 });
            fireEvent.pointerUp(slider, { pointerId: 1 });

            expect(onChange.mock.calls).toEqual([
                [1, true],
                [1, false],
                [6, true],
                [6, false],
            ]);
        });

        it.each([
            ['double-click', (slider: HTMLElement) => fireEvent.doubleClick(slider)],
            [
                'alt-click',
                (slider: HTMLElement) =>
                    fireEvent.pointerDown(slider, { button: 0, pointerId: 1, clientY: 50, altKey: true }),
            ],
        ])('resets currentValueRef on %s immediately after a keyboard step before re-render', (_label, reset) => {
            const onChange = vi.fn();
            render(<Fader value={0} onChange={onChange} defaultValue={0} min={-70} max={6} step={1} />);
            const slider = screen.getByRole('slider');

            fireEvent.keyDown(slider, { key: 'ArrowUp' });
            reset(slider);
            fireEvent.keyDown(slider, { key: 'ArrowDown' });
            fireEvent.keyUp(slider, { key: 'ArrowDown' });

            expect(onChange.mock.calls).toEqual([
                [1, true],
                [1, false],
                [0, false],
                [-1, true],
                [-1, false],
            ]);
        });
    });

    // A drag that ends by anything other than pointerup left draggingRef stuck
    // true, so plain hover afterwards kept writing the value.
    describe('drag finalization (audit M-082)', () => {
        const startDrag = (): { slider: HTMLElement; onChange: ReturnType<typeof vi.fn> } => {
            const onChange = vi.fn();
            render(<Fader value={0} onChange={onChange} min={-70} max={6} height={100} />);
            const slider = screen.getByRole('slider');
            const cap = slider.querySelector('[data-role="fader-cap"]') as HTMLElement;
            fireEvent.pointerDown(cap, { button: 0, pointerId: 7, clientY: 50 });
            onChange.mockClear();
            return { slider, onChange };
        };

        it('should stop tracking the pointer after pointercancel', () => {
            const { slider, onChange } = startDrag();
            fireEvent.pointerCancel(slider, { pointerId: 7 });
            fireEvent.pointerMove(slider, { pointerId: 7, clientY: 10 });
            expect(onChange).not.toHaveBeenCalled();
        });

        it('should stop tracking the pointer after capture is lost', () => {
            const { slider, onChange } = startDrag();
            fireEvent.lostPointerCapture(slider, { pointerId: 7 });
            fireEvent.pointerMove(slider, { pointerId: 7, clientY: 10 });
            expect(onChange).not.toHaveBeenCalled();
        });

        it('should stop tracking the pointer when the window loses focus mid-drag', () => {
            const { slider, onChange } = startDrag();
            fireEvent(window, new Event('blur'));
            fireEvent.pointerMove(slider, { pointerId: 7, clientY: 10 });
            expect(onChange).not.toHaveBeenCalled();
        });

        it('should stop tracking the pointer when the document is hidden mid-drag', () => {
            const { slider, onChange } = startDrag();
            const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
            fireEvent(document, new Event('visibilitychange'));
            visibility.mockRestore();
            fireEvent.pointerMove(slider, { pointerId: 7, clientY: 10 });
            expect(onChange).not.toHaveBeenCalled();
        });

        it('should stop tracking the pointer when focus leaves the control mid-drag', () => {
            const { slider, onChange } = startDrag();
            fireEvent.blur(slider);
            fireEvent.pointerMove(slider, { pointerId: 7, clientY: 10 });
            expect(onChange).not.toHaveBeenCalled();
        });

        it('should keep dragging while the pointer is still down', () => {
            const { slider, onChange } = startDrag();
            fireEvent.pointerMove(slider, { pointerId: 7, clientY: 10 });
            expect(onChange).toHaveBeenCalledWith(6, true);
        });
    });

    // A panel switch (e.g. a keyboard shortcut) can
    // unmount the fader mid-drag without ever firing blur, visibilitychange,
    // or pointerup, and the blur/visibility effect's own cleanup only removed
    // its listeners. Without finalizing there too, the gesture never settles:
    // the engine is stuck on the last transient while the store, peers,
    // persistence, and offline render all hold the pre-drag value.
    describe('drag finalization on unmount', () => {
        it('should settle a drag interrupted by unmounting the component', () => {
            const onChange = vi.fn();
            const { unmount } = render(<Fader value={0} onChange={onChange} min={-70} max={6} height={100} />);
            const slider = screen.getByRole('slider');
            const cap = slider.querySelector('[data-role="fader-cap"]') as HTMLElement;
            fireEvent.pointerDown(cap, { button: 0, pointerId: 13, clientY: 50 });
            fireEvent.pointerMove(slider, { pointerId: 13, clientY: 40 });

            const transientsBeforeUnmount = onChange.mock.calls.filter((call) => call[1] === true);
            const lastTransientValue = onChange.mock.calls.at(-1)![0];

            unmount();

            const transientsAfterUnmount = onChange.mock.calls.filter((call) => call[1] === true);
            expect(transientsAfterUnmount).toHaveLength(transientsBeforeUnmount.length);
            expect(onChange.mock.calls.filter((call) => call[1] === false)).toEqual([[lastTransientValue, false]]);
        });

        it('should emit nothing when unmounting with no drag open', () => {
            const onChange = vi.fn();
            const { unmount } = render(<Fader value={0} onChange={onChange} min={-70} max={6} height={100} />);

            unmount();

            expect(onChange).not.toHaveBeenCalled();
        });
    });

    describe('motorized driven automation', () => {
        it('moves the cap rail via translate3d, marks the set value, and keeps aria on the set value', () => {
            const drivenRef = createRef<DrivenValueHandle>();
            const { container } = render(
                <Fader value={20} onChange={vi.fn()} min={0} max={100} height={100} drivenValueRef={drivenRef} />
            );
            const slider = screen.getByRole('slider');
            const capRail = container.querySelector<HTMLElement>('[data-role="fader-cap-rail"]')!;
            const baseMark = container.querySelector<HTMLElement>('[data-role="fader-driven"]')!;

            expect(capRail.style.getPropertyValue('--fader-driven-transform')).toBe('');
            expect(baseMark).not.toBeVisible();

            drivenRef.current?.show(80);

            expect(capRail.style.getPropertyValue('--fader-driven-transform')).toBe('translate3d(0, -60%, 0)');
            expect(baseMark).toBeVisible();
            expect(baseMark.style.bottom).toBe('20%');
            expect(slider).toHaveAttribute('aria-valuenow', '20');

            drivenRef.current?.show(null);

            expect(capRail.style.getPropertyValue('--fader-driven-transform')).toBe('');
            expect(baseMark).not.toBeVisible();
        });

        it('starts cap drags from the live driven value, follows the hand, and springs back on release', () => {
            const drivenRef = createRef<DrivenValueHandle>();
            const onChange = vi.fn();
            const { container } = render(
                <Fader value={20} onChange={onChange} min={0} max={100} step={1} height={100} drivenValueRef={drivenRef} />
            );
            const slider = screen.getByRole('slider');
            const capRail = container.querySelector<HTMLElement>('[data-role="fader-cap-rail"]')!;
            const cap = container.querySelector<HTMLElement>('[data-role="fader-cap"]')!;
            const baseMark = container.querySelector<HTMLElement>('[data-role="fader-driven"]')!;

            drivenRef.current?.show(80);
            expect(capRail.style.getPropertyValue('--fader-driven-transform')).toBe('translate3d(0, -60%, 0)');

            // Grabbing the cap keeps it at the driven value before any drag movement.
            fireEvent.pointerDown(cap, { button: 0, pointerId: 1, clientY: 50 });
            expect(onChange).not.toHaveBeenCalled();
            expect(capRail.style.getPropertyValue('--fader-driven-transform')).toBe('translate3d(0, -60%, 0)');

            // Moving 10px up on a 100px track adds 10 from the live driven value 80 -> 90.
            fireEvent.pointerMove(slider, { pointerId: 1, clientY: 40 });
            expect(onChange).toHaveBeenCalledWith(90, true);
            expect(capRail.style.getPropertyValue('--fader-driven-transform')).toBe('');
            expect(baseMark).not.toBeVisible();

            fireEvent.pointerUp(slider, { pointerId: 1 });
            expect(onChange).toHaveBeenLastCalledWith(90, false);
            expect(capRail.style.getPropertyValue('--fader-driven-transform')).toBe('translate3d(0, -60%, 0)');
            expect(baseMark).toBeVisible();
        });

        it('keeps the cap at the driven value and emits nothing on a bare cap click', () => {
            const drivenRef = createRef<DrivenValueHandle>();
            const onChange = vi.fn();
            const { container } = render(
                <Fader value={20} onChange={onChange} min={0} max={100} height={100} drivenValueRef={drivenRef} />
            );
            const slider = screen.getByRole('slider');
            const capRail = container.querySelector<HTMLElement>('[data-role="fader-cap-rail"]')!;
            const cap = container.querySelector<HTMLElement>('[data-role="fader-cap"]')!;
            const baseMark = container.querySelector<HTMLElement>('[data-role="fader-driven"]')!;

            drivenRef.current?.show(80);
            fireEvent.pointerDown(cap, { button: 0, pointerId: 1, clientY: 50 });
            fireEvent.pointerUp(slider, { pointerId: 1 });

            expect(onChange).not.toHaveBeenCalled();
            expect(capRail.style.getPropertyValue('--fader-driven-transform')).toBe('translate3d(0, -60%, 0)');
            expect(baseMark).toBeVisible();
        });

        it('continues moving the cap rail under prefers-reduced-motion: reduce', () => {
            const matchMediaSpy = vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
                matches: query === '(prefers-reduced-motion: reduce)',
                media: query,
                onchange: null,
                addListener: vi.fn(),
                removeListener: vi.fn(),
                addEventListener: vi.fn(),
                removeEventListener: vi.fn(),
                dispatchEvent: vi.fn(),
            }));
            try {
                const drivenRef = createRef<DrivenValueHandle>();
                const { container } = render(
                    <Fader value={20} onChange={vi.fn()} min={0} max={100} height={100} drivenValueRef={drivenRef} />
                );
                const capRail = container.querySelector<HTMLElement>('[data-role="fader-cap-rail"]')!;

                drivenRef.current?.show(80);

                expect(capRail.style.getPropertyValue('--fader-driven-transform')).toBe('translate3d(0, -60%, 0)');
                expect(capRail.className).not.toContain('motion-reduce');
                expect(capRail.className).not.toContain('transition');
            } finally {
                matchMediaSpy.mockRestore();
            }
        });
    });

    /**
     * The settle-then-commit half of the `onChange` contract, mirroring
     * `RotaryKnob`. Without it a caller that persists on every sample turns one
     * drag into one project write per pointer move — and one undo entry each.
     */
    describe('gesture settling', () => {
        type ChangeSpy = ReturnType<typeof vi.fn<(value: number, isTransient?: boolean) => void>>;

        const dragTo = (clientY: number): ChangeSpy => {
            const onChange: ChangeSpy = vi.fn();
            render(<Fader value={0} onChange={onChange} min={-70} max={6} height={100} />);
            const slider = screen.getByRole('slider');
            const cap = slider.querySelector('[data-role="fader-cap"]') as HTMLElement;
            fireEvent.pointerDown(cap, { button: 0, pointerId: 9, clientY: 50 });
            fireEvent.pointerMove(slider, { pointerId: 9, clientY });
            return onChange;
        };

        it('should flag every pointer sample transient and commit once on release', () => {
            const onChange = dragTo(45);
            const slider = screen.getByRole('slider');
            fireEvent.pointerMove(slider, { pointerId: 9, clientY: 40 });
            const duringDrag = onChange.mock.calls.map((call) => call[1]);
            expect(duringDrag).toEqual([true, true]);

            fireEvent.pointerUp(slider, { pointerId: 9 });

            const commits = onChange.mock.calls.filter((call) => call[1] === false);
            expect(commits).toHaveLength(1);
            expect(commits[0]![0]).toBe(onChange.mock.calls.at(-2)![0]);
        });

        it('should commit the settled value when the OS steals the gesture', () => {
            const onChange = dragTo(40);
            const draggedValue = onChange.mock.calls.at(-1)![0];

            fireEvent.pointerCancel(screen.getByRole('slider'), { pointerId: 9 });

            expect(onChange.mock.calls.filter((call) => call[1] === false)).toEqual([[draggedValue, false]]);
        });

        it('should commit nothing when the press never moved the value', () => {
            const onChange = vi.fn();
            render(<Fader value={0} onChange={onChange} min={-70} max={6} height={100} />);
            const slider = screen.getByRole('slider');
            const cap = slider.querySelector('[data-role="fader-cap"]') as HTMLElement;
            fireEvent.pointerDown(cap, { button: 0, pointerId: 9, clientY: 50 });
            fireEvent.pointerUp(slider, { pointerId: 9 });
            expect(onChange).not.toHaveBeenCalled();
        });

        it('should commit a groove press that jumped the value without ever moving', () => {
            const onChange = vi.fn();
            const { container } = render(<Fader value={-70} onChange={onChange} min={-70} max={6} height={100} />);
            const root = container.firstChild as HTMLElement;
            fireEvent.pointerDown(root, { button: 0, pointerId: 9, clientY: 50, clientX: 20, bubbles: true });
            const jumped = onChange.mock.calls.at(-1)!;
            expect(jumped[1]).toBe(true);

            fireEvent.pointerUp(root, { pointerId: 9 });

            expect(onChange.mock.calls.filter((call) => call[1] === false)).toEqual([[jumped[0], false]]);
        });

        it('should still settle a drag that moves away and returns to its start value', () => {
            const onChange = vi.fn();
            render(<Fader value={0} onChange={onChange} min={-70} max={6} height={100} />);
            const slider = screen.getByRole('slider');
            const cap = slider.querySelector('[data-role="fader-cap"]') as HTMLElement;
            const startValue = 0;

            fireEvent.pointerDown(cap, { button: 0, pointerId: 12, clientY: 50 });
            fireEvent.pointerMove(slider, { pointerId: 12, clientY: 40 });
            // Back to the exact pixel the gesture began from — the settled value
            // equals the start value, but the gesture still drove the engine
            // through the transient in between and must still close out.
            fireEvent.pointerMove(slider, { pointerId: 12, clientY: 50 });
            fireEvent.pointerUp(slider, { pointerId: 12 });

            const transients = onChange.mock.calls.filter((call) => call[1] === true);
            expect(transients.length).toBeGreaterThan(0);
            expect(onChange.mock.calls.filter((call) => call[1] === false)).toEqual([[startValue, false]]);
        });
    });

    /**
     * A second pointer (touch or pen; a mouse cannot repeat a `pointerdown`
     * under capture) pressing while a drag is already open is blocked
     * outright in `handlePointerDown` — the already-captured pointer keeps
     * the gesture exclusively. `handlePointerMove` and `handlePointerInterrupt`
     * (which backs `onPointerUp` and `onPointerCancel`) now compare `event.pointerId`
     * against `activePointerIdRef.current` too: a second pointer's own moves
     * can no longer steer the cap, and its own release can no longer
     * finalize — let alone settle — the first pointer's still-open gesture.
     * `onLostPointerCapture` is not exempt: a second touch that
     * `handlePointerDown` ignored still gets implicit pointer capture and
     * still fires `lostpointercapture` on the root when it lifts (measured in
     * Chromium), so it carries the same `activePointerIdRef` guard as
     * `pointercancel`. Only `onBlur` and the window `blur`/`visibilitychange`
     * listeners finalize unconditionally, because those carry no `pointerId`
     * at all.
     */
    describe('second pointer during an open drag', () => {
        it('should keep the gesture under the first pointer while a second pointer presses, moves, and lifts', () => {
            const onChange = vi.fn();
            render(<Fader value={0} onChange={onChange} min={-70} max={6} height={100} />);
            const slider = screen.getByRole('slider');
            const cap = slider.querySelector('[data-role="fader-cap"]') as HTMLElement;

            fireEvent.pointerDown(cap, { button: 0, pointerId: 1, clientY: 50 });
            fireEvent.pointerMove(slider, { pointerId: 1, clientY: 45 });
            expect(onChange.mock.calls.filter((call) => call[1] === true)).toEqual([[4, true]]);

            // Pointer 2 presses during the open drag: blocked outright, no call.
            fireEvent.pointerDown(cap, { button: 0, pointerId: 2, clientY: 50 });
            expect(onChange.mock.calls).toHaveLength(1);

            // Pointer 2 moves: its pointerId does not match the captured
            // pointer, so it must not steer the cap. With `startY`/`startValue`
            // still pointer 1's, this delta would compute 6 if the check were
            // missing — that value must never appear among the transients.
            fireEvent.pointerMove(slider, { pointerId: 2, clientY: 20 });
            expect(onChange.mock.calls.filter((call) => call[1] === true)).toEqual([[4, true]]);
            expect(onChange.mock.calls).toHaveLength(1);

            // Pointer 2 lifts: its pointerId does not match the captured
            // pointer either, so it must not finalize — let alone settle —
            // pointer 1's still-open gesture.
            fireEvent.pointerUp(slider, { pointerId: 2 });
            expect(onChange.mock.calls.filter((call) => call[1] === false)).toEqual([]);

            // Pointer 1 is still driving the gesture: its own next move keeps
            // emitting transients under its own value.
            fireEvent.pointerMove(slider, { pointerId: 1, clientY: 43 });
            expect(onChange.mock.calls.filter((call) => call[1] === true)).toEqual([
                [4, true],
                [5.5, true],
            ]);
            expect(onChange.mock.calls.filter((call) => call[1] === false)).toEqual([]);

            // Pointer 1's own release settles the gesture exactly once, at
            // pointer 1's own last value.
            fireEvent.pointerUp(slider, { pointerId: 1 });
            expect(onChange.mock.calls.filter((call) => call[1] === false)).toEqual([[5.5, false]]);
            expect(onChange.mock.calls).toHaveLength(3);
        });

        it('should ignore an alt-click reset from a second pointer during an open drag', () => {
            const onChange = vi.fn();
            render(<Fader value={0} onChange={onChange} min={-70} max={6} height={100} defaultValue={0} />);
            const slider = screen.getByRole('slider');
            const cap = slider.querySelector('[data-role="fader-cap"]') as HTMLElement;

            fireEvent.pointerDown(cap, { button: 0, pointerId: 1, clientY: 50 });
            fireEvent.pointerMove(slider, { pointerId: 1, clientY: 45 });
            onChange.mockClear();

            // Pointer 2's alt-click during the open drag must not fire the
            // default-value reset — that would settle the wrong gesture.
            fireEvent.pointerDown(cap, { button: 0, pointerId: 2, clientY: 50, altKey: true });
            expect(onChange).not.toHaveBeenCalled();

            // Pointer 1's own drag must still be alive: further moves keep
            // emitting transients, and its own release settles normally.
            fireEvent.pointerMove(slider, { pointerId: 1, clientY: 35 });
            expect(onChange).toHaveBeenCalledWith(6, true);

            fireEvent.pointerUp(slider, { pointerId: 1 });
            expect(onChange.mock.calls.filter((call) => call[1] === false)).toEqual([[6, false]]);
        });

        it('should not finalize the open drag when a second pointer that never captured loses capture', () => {
            const onChange = vi.fn();
            render(<Fader value={0} onChange={onChange} min={-70} max={6} height={100} />);
            const slider = screen.getByRole('slider');
            const cap = slider.querySelector('[data-role="fader-cap"]') as HTMLElement;

            fireEvent.pointerDown(cap, { button: 0, pointerId: 1, clientY: 50 });
            fireEvent.pointerMove(slider, { pointerId: 1, clientY: 45 });
            expect(onChange.mock.calls.filter((call) => call[1] === true)).toEqual([[4, true]]);

            // Pointer 2 presses, moves, and lifts during the open drag: blocked
            // outright by handlePointerDown, and its lift is a plain pointerup.
            fireEvent.pointerDown(cap, { button: 0, pointerId: 2, clientY: 50 });
            fireEvent.pointerMove(slider, { pointerId: 2, clientY: 20 });
            fireEvent.pointerUp(slider, { pointerId: 2 });

            // A second touch that handlePointerDown ignored still receives
            // implicit pointer capture from the browser and still fires
            // `lostpointercapture` on the root when it lifts (measured in
            // Chromium). That must not finalize pointer 1's still-open drag.
            fireEvent.lostPointerCapture(slider, { pointerId: 2 });
            expect(onChange.mock.calls.filter((call) => call[1] === false)).toEqual([]);

            // Pointer 1 is still driving the gesture.
            fireEvent.pointerMove(slider, { pointerId: 1, clientY: 43 });
            expect(onChange.mock.calls.filter((call) => call[1] === true)).toEqual([
                [4, true],
                [5.5, true],
            ]);
            expect(onChange.mock.calls.filter((call) => call[1] === false)).toEqual([]);

            fireEvent.pointerUp(slider, { pointerId: 1 });
            expect(onChange.mock.calls.filter((call) => call[1] === false)).toEqual([[5.5, false]]);
        });

        it('should not finalize the open drag when a second pointer that never captured is cancelled', () => {
            const onChange = vi.fn();
            render(<Fader value={0} onChange={onChange} min={-70} max={6} height={100} />);
            const slider = screen.getByRole('slider');
            const cap = slider.querySelector('[data-role="fader-cap"]') as HTMLElement;

            fireEvent.pointerDown(cap, { button: 0, pointerId: 1, clientY: 50 });
            fireEvent.pointerMove(slider, { pointerId: 1, clientY: 45 });
            expect(onChange.mock.calls.filter((call) => call[1] === true)).toEqual([[4, true]]);

            fireEvent.pointerDown(cap, { button: 0, pointerId: 2, clientY: 50 });
            fireEvent.pointerMove(slider, { pointerId: 2, clientY: 20 });
            fireEvent.pointerUp(slider, { pointerId: 2 });

            // Same shape as the lost-capture case above, but the OS steals the
            // second pointer with `pointercancel` instead.
            fireEvent.pointerCancel(slider, { pointerId: 2 });
            expect(onChange.mock.calls.filter((call) => call[1] === false)).toEqual([]);

            fireEvent.pointerMove(slider, { pointerId: 1, clientY: 43 });
            expect(onChange.mock.calls.filter((call) => call[1] === true)).toEqual([
                [4, true],
                [5.5, true],
            ]);
            expect(onChange.mock.calls.filter((call) => call[1] === false)).toEqual([]);

            fireEvent.pointerUp(slider, { pointerId: 1 });
            expect(onChange.mock.calls.filter((call) => call[1] === false)).toEqual([[5.5, false]]);
        });

        it('should still finalize on the owning pointer’s own lost capture', () => {
            const onChange = vi.fn();
            render(<Fader value={0} onChange={onChange} min={-70} max={6} height={100} />);
            const slider = screen.getByRole('slider');
            const cap = slider.querySelector('[data-role="fader-cap"]') as HTMLElement;

            fireEvent.pointerDown(cap, { button: 0, pointerId: 1, clientY: 50 });
            fireEvent.pointerMove(slider, { pointerId: 1, clientY: 45 });
            expect(onChange.mock.calls.filter((call) => call[1] === true)).toEqual([[4, true]]);

            // The owner's own capture loss still finalizes the gesture — this
            // guard only screens out pointers that were never the owner.
            fireEvent.lostPointerCapture(slider, { pointerId: 1 });
            expect(onChange.mock.calls.filter((call) => call[1] === false)).toEqual([[4, false]]);
        });
    });

    it('should mark the root touch-none so a vertical drag is not claimed as a scroll pan', () => {
        const { container } = render(<Fader value={0} onChange={vi.fn()} min={-70} max={6} />);
        const root = container.firstChild as HTMLElement;
        expect(root.className).toContain('touch-none');
    });

    /**
     * The capture calls used to sit behind `typeof … === 'function'` probes.
     * Every engine this app ships on implements `setPointerCapture`, so the
     * false branch was unreachable; all it could ever do was turn a missing
     * capture into a drag that silently breaks at the element edge.
     *
     * These assert the *call sites*, not the effect. The test environment stubs
     * both methods as no-ops for jsdom, and jsdom has no capture implementation
     * of its own, so no test in this repo can prove capture actually retargets
     * events to the fader. What is provable, and what regressed without these,
     * is that the element is asked to take capture on `pointerdown` and asked to
     * give it back on every path a drag can end by.
     */
    describe('pointer capture call sites', () => {
        const installPointerCaptureSpy = (element: HTMLElement): string[] => {
            const calls: string[] = [];
            Object.defineProperty(element, 'setPointerCapture', {
                configurable: true,
                value: (pointerId: number): void => {
                    calls.push(`set:${pointerId}`);
                },
            });
            Object.defineProperty(element, 'releasePointerCapture', {
                configurable: true,
                value: (pointerId: number): void => {
                    calls.push(`release:${pointerId}`);
                },
            });
            return calls;
        };

        const renderWithCaptureSpy = (): { slider: HTMLElement; calls: string[] } => {
            render(<Fader value={0} onChange={vi.fn()} defaultValue={0} min={-70} max={6} height={100} />);
            const slider = screen.getByRole('slider');
            return { slider, calls: installPointerCaptureSpy(slider) };
        };

        it('should take capture on pointer down and give it back on pointer up', () => {
            const { slider, calls } = renderWithCaptureSpy();
            fireEvent.pointerDown(slider, { button: 0, pointerId: 7, clientY: 50, clientX: 20 });
            expect(calls).toEqual(['set:7']);
            fireEvent.pointerUp(slider, { pointerId: 7 });
            expect(calls).toEqual(['set:7', 'release:7']);
        });

        it('should give capture back when the drag ends by pointercancel', () => {
            const { slider, calls } = renderWithCaptureSpy();
            fireEvent.pointerDown(slider, { button: 0, pointerId: 8, clientY: 50, clientX: 20 });
            fireEvent.pointerCancel(slider, { pointerId: 8 });
            expect(calls).toEqual(['set:8', 'release:8']);
        });

        it('should give capture back when the window loses focus mid-drag', () => {
            const { slider, calls } = renderWithCaptureSpy();
            fireEvent.pointerDown(slider, { button: 0, pointerId: 9, clientY: 50, clientX: 20 });
            fireEvent(window, new Event('blur'));
            expect(calls).toEqual(['set:9', 'release:9']);
        });

        it('should take no capture when the press is not the primary button', () => {
            const { slider, calls } = renderWithCaptureSpy();
            fireEvent.pointerDown(slider, { button: 2, pointerId: 10, clientY: 50, clientX: 20 });
            expect(calls).toEqual([]);
        });

        it('should take no capture when an alt-press resets to the default instead of dragging', () => {
            const { slider, calls } = renderWithCaptureSpy();
            fireEvent.pointerDown(slider, { button: 0, pointerId: 11, clientY: 50, clientX: 20, altKey: true });
            expect(calls).toEqual([]);
        });
    });

    it('should apply every tone variant while dragging', () => {
        const tones = [
            'neutral',
            'amber',
            'cyan',
            'peach',
            'lavender',
            'mint',
            'steel',
            'danger',
            'rose',
            'indigo',
            'sage',
            'copper',
        ] as const;
        for (const tone of tones) {
            const onChange = vi.fn();
            const { container, unmount } = render(
                <Fader value={0} onChange={onChange} min={-70} max={6} tone={tone} />
            );
            const root = container.firstChild as HTMLElement;
            const cap = root.querySelector('[data-role="fader-cap"]') as HTMLElement;
            fireEvent.pointerDown(cap, { button: 0, pointerId: 10, clientY: 40 });
            fireEvent.pointerUp(root, { pointerId: 10 });
            unmount();
        }
    });
});
