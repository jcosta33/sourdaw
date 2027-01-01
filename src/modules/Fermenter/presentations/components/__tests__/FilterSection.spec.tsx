import { type ReactElement } from 'react';

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, it, expect, vi } from 'vitest';

import { type RotaryKnobComponent } from '#/components/daw/RotaryKnob';

import { DEFAULT_PATCH } from '../../../models/FermenterPatch';
import { FilterSection } from '../FilterSection';

// Test-only Knob: surfaces paramId and invokes onChange on click.
function TestKnob({
    paramId,
    value,
    onChange,
}: {
    paramId?: string;
    value: number;
    onChange: (v: number) => void;
}): ReactElement {
    return (
        <button
            type="button"
            data-testid="knob"
            data-paramid={paramId}
            data-value={value}
            onClick={() => onChange(0.9)}
        >
            knob
        </button>
    );
}

const knob = TestKnob as unknown as RotaryKnobComponent;

function defaultProps(overrides: Record<string, unknown> = {}) {
    return {
        rotaryKnob: knob,
        model: DEFAULT_PATCH.filterModel,
        cutoff: DEFAULT_PATCH.filterCutoff,
        resonance: DEFAULT_PATCH.filterResonance,
        mode: DEFAULT_PATCH.filterMode,
        envAmount: DEFAULT_PATCH.filterEnvAmount,
        drive: DEFAULT_PATCH.filterDrive,
        keytrack: DEFAULT_PATCH.filterKeytrack,
        onModelChange: vi.fn(),
        onCutoffChange: vi.fn(),
        onResonanceChange: vi.fn(),
        onModeChange: vi.fn(),
        onEnvAmountChange: vi.fn(),
        onDriveChange: vi.fn(),
        onKeytrackChange: vi.fn(),
        readPatchValue: () => 0,
        ...overrides,
    };
}

function knobByParamId(paramId: string): HTMLElement | undefined {
    return screen.getAllByTestId('knob').find((k) => k.dataset.paramid === paramId);
}

describe('FilterSection', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
        vi.useRealTimers();
    });
    describe('model selection', () => {
        it.each([
            [0, 'SVF (Clean)'],
            [1, 'Moog (Warm)'],
            [2, 'Diode (Acid)'],
            [3, 'Formant (Vowel)'],
            [4, 'MS-20 (Grit)'],
            [5, 'SEM (Cream)'],
        ])('routes model index %i chip click to onModelChange', (index, label) => {
            const onModelChange = vi.fn();
            render(<FilterSection {...defaultProps({ onModelChange })} />);
            fireEvent.click(screen.getByRole('button', { name: label }));
            expect(onModelChange).toHaveBeenLastCalledWith(index);
        });
    });

    describe('filter type keys', () => {
        const typeKey = (name: string) => screen.getByRole('button', { name });

        it('shows the LP/HP/BP/Notch type keys live when model is SVF (0)', () => {
            render(<FilterSection {...defaultProps({ model: 0 })} />);
            expect(typeKey('Low Pass')).not.toHaveAccessibleDescription();
            expect(typeKey('Notch')).not.toHaveAccessibleDescription();
        });

        it('keeps the type keys for a model without types, with the reason', () => {
            render(<FilterSection {...defaultProps({ model: 1 })} />);
            expect(typeKey('Low Pass')).toHaveAccessibleDescription('Only SVF and SEM have filter types.');
        });

        it.each([
            [1, 'Moog'],
            [2, 'Diode'],
            [3, 'Formant'],
            [4, 'MS-20'],
            [5, 'SEM'],
        ])('names model %i on the picture', (model, name) => {
            const { container } = render(<FilterSection {...defaultProps({ model })} />);
            const picture = container.querySelector<HTMLElement>('[data-filter-display]')!;
            expect(within(picture).getByText(name)).toBeInTheDocument();
        });

        it('routes a type-key click to onModeChange with the clicked index', () => {
            const onModeChange = vi.fn();
            render(<FilterSection {...defaultProps({ model: 0, onModeChange })} />);
            fireEvent.click(typeKey('High Pass'));
            expect(onModeChange).toHaveBeenLastCalledWith(1);
            fireEvent.click(typeKey('Band Pass'));
            expect(onModeChange).toHaveBeenLastCalledWith(2);
            fireEvent.click(typeKey('Notch'));
            expect(onModeChange).toHaveBeenLastCalledWith(3);
        });

        it('centres the type keys on the knobs’ height, as Warp’s keys are centred', () => {
            render(<FilterSection {...defaultProps()} />);
            const keys = screen.getByRole('group', { name: 'Filter type' });

            const box = keys.closest<HTMLElement>('.items-center');

            expect(box).toHaveClass('flex', 'flex-1', 'items-center');
            expect(screen.getByRole('group', { name: 'Type' })).toContainElement(box);
        });
    });

    describe('cutoff readout formatting', () => {
        it('formats sub-1kHz cutoffs as a rounded whole number of Hz', () => {
            render(<FilterSection {...defaultProps({ cutoff: 845.6 })} />);
            expect(screen.getByText('846 Hz')).toBeInTheDocument();
        });

        it('formats 1kHz+ cutoffs as kilohertz with one decimal', () => {
            render(<FilterSection {...defaultProps({ cutoff: 5200 })} />);
            expect(screen.getByText('5.2 kHz')).toBeInTheDocument();
        });
    });

    describe('knob routing', () => {
        it('routes Cutoff/Reso/Drive/Env/Key knobs to their callbacks', () => {
            const onCutoffChange = vi.fn();
            const onResonanceChange = vi.fn();
            const onDriveChange = vi.fn();
            const onEnvAmountChange = vi.fn();
            const onKeytrackChange = vi.fn();
            render(
                <FilterSection
                    {...defaultProps({
                        onCutoffChange,
                        onResonanceChange,
                        onDriveChange,
                        onEnvAmountChange,
                        onKeytrackChange,
                    })}
                />
            );

            fireEvent.click(knobByParamId('filterCutoff')!);
            expect(onCutoffChange).toHaveBeenLastCalledWith(0.9);
            fireEvent.click(knobByParamId('filterResonance')!);
            expect(onResonanceChange).toHaveBeenLastCalledWith(0.9);
            fireEvent.click(knobByParamId('filterDrive')!);
            expect(onDriveChange).toHaveBeenLastCalledWith(0.9);
            fireEvent.click(knobByParamId('filterEnvAmount')!);
            expect(onEnvAmountChange).toHaveBeenLastCalledWith(0.9);
            fireEvent.click(knobByParamId('filterKeytrack')!);
            expect(onKeytrackChange).toHaveBeenLastCalledWith(0.9);
        });
    });

    describe('interactive filter curve', () => {
        // A drag on the picture sets the cutoff (horizontal) and the resonance
        // (vertical). Drive a known pointer path and assert the section routes
        // both to its callbacks.
        function mockCanvasRect(width: number, height: number): void {
            const canvas = screen.getByRole('img');
            canvas.getBoundingClientRect = () => ({
                left: 0,
                top: 0,
                width,
                height,
                right: width,
                bottom: height,
                x: 0,
                y: 0,
                toJSON: () => ({}),
            });
        }

        it('routes a horizontal drag to onCutoffChange and a vertical drag to onResonanceChange', () => {
            const onCutoffChange = vi.fn();
            const onResonanceChange = vi.fn();
            render(
                <FilterSection
                    {...defaultProps({
                        model: 0,
                        cutoff: 1000,
                        resonance: 1,
                        onCutoffChange,
                        onResonanceChange,
                    })}
                />
            );
            const canvas = screen.getByRole('img');
            mockCanvasRect(500, 120);

            fireEvent.pointerDown(canvas, { clientX: 0, clientY: 60, pointerId: 1 });
            fireEvent.pointerMove(canvas, { clientX: 250, clientY: 30, pointerId: 1 });

            // A real drag emits both params; assert the section routed them.
            expect(onCutoffChange).toHaveBeenCalled();
            expect(onResonanceChange).toHaveBeenCalled();
        });

        it('expands the filter graph width beyond 500px when the container is wider', () => {
            const resizeCallbacks: ResizeObserverCallback[] = [];
            class MockResizeObserver {
                constructor(callback: ResizeObserverCallback) {
                    resizeCallbacks.push(callback);
                }
                observe(): void {}
                unobserve(): void {}
                disconnect(): void {}
            }
            vi.stubGlobal('ResizeObserver', MockResizeObserver);
            vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
            let width = 0;
            vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(() => width);
            vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(() => 180);

            render(<FilterSection {...defaultProps()} />);
            const canvas = screen.getByRole<HTMLCanvasElement>('img');

            act(() => {
                width = 580;
                for (const callback of resizeCallbacks) {
                    callback([], {} as ResizeObserver);
                }
                vi.advanceTimersByTime(16);
            });

            expect(canvas.width).toBe(580);
        });
    });

    describe('legible typography', () => {
        it('uses text-[11px] for Cutoff, Resonance names and values, and the picture labels', () => {
            render(<FilterSection {...defaultProps({ model: 1, cutoff: 845.6, resonance: 2.5 })} />);

            const pictureLabel = screen.getByText('846 Hz, resonance 2.5');
            // On the label itself, so that no size set on it can pass under its container's.
            const sizes = Array.from(pictureLabel.classList).filter((name) =>
                /(?:^|:)text-(?:\[|(?:xs|sm|base|lg|[2-9]?xl)(?:\/|$))/u.test(name)
            );
            expect(sizes).toEqual(['text-[11px]']);
            expect(screen.getByText('Cutoff')).toHaveClass('text-[11px]');
            expect(screen.getByText('846 Hz')).toHaveClass('text-[11px]');
            expect(screen.getByText('Resonance')).toHaveClass('text-[11px]');
            expect(screen.getByText('2.5')).toHaveClass('text-[11px]');
        });
    });
});
