import { useState } from 'react';

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { StepPatternEditor } from '../StepPatternEditor';

import type { ArpStep } from '../../../models/ArpPattern';

function makeStep(overrides: Partial<ArpStep> = {}): ArpStep {
    return {
        active: true,
        stepType: 'note',
        noteSelector: { type: 'next' },
        velocity: 100,
        velocityOverride: false,
        gateMul: 1,
        octaveOffset: 0,
        semitoneOffset: 0,
        probability: 1,
        ratchet: 1,
        ...overrides,
    };
}

function renderEditor(steps: ArpStep[], props: Record<string, unknown> = {}) {
    render(
        <StepPatternEditor steps={steps} currentStep={0} onStepChange={vi.fn()} onLengthChange={vi.fn()} {...props} />
    );
}

function withStepRect(run: () => void): void {
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 20, 40));
    try {
        run();
    } finally {
        rect.mockRestore();
    }
}

function withNavigatorPlatform(platform: string, run: () => void): void {
    const ownDescriptor = Object.getOwnPropertyDescriptor(navigator, 'platform');
    Object.defineProperty(navigator, 'platform', {
        configurable: true,
        value: platform,
    });
    try {
        run();
    } finally {
        if (ownDescriptor) {
            Object.defineProperty(navigator, 'platform', ownDescriptor);
        } else {
            Reflect.deleteProperty(navigator, 'platform');
        }
    }
}

function StatefulStepPatternEditor({
    initialSteps,
    onStepChange,
    onStrokeStart,
    onStrokeEnd,
}: {
    initialSteps: ArpStep[];
    onStepChange?: (index: number, step: ArpStep, source?: { stroke: boolean }) => void;
    onStrokeStart?: () => void;
    onStrokeEnd?: () => void;
}) {
    const [steps, setSteps] = useState(initialSteps);
    return (
        <StepPatternEditor
            steps={steps}
            currentStep={0}
            onStepChange={(index, step, source) => {
                setSteps((prev) => prev.map((entry, idx) => (idx === index ? step : entry)));
                onStepChange?.(index, step, source);
            }}
            onLengthChange={vi.fn()}
            onStrokeStart={onStrokeStart}
            onStrokeEnd={onStrokeEnd}
        />
    );
}

describe('StepPatternEditor — step count readout', () => {
    it('renders "Steps: N" with the current step count', () => {
        renderEditor([makeStep(), makeStep(), makeStep()]);
        expect(screen.getByText('Steps: 3')).toBeInTheDocument();
    });
});

describe('StepPatternEditor — length control buttons', () => {
    it('calls onLengthChange(4) with steps.length + 1 when + button clicked', () => {
        const onLengthChange = vi.fn();
        renderEditor([makeStep(), makeStep()], { onLengthChange });
        // The "+" button in the length control row
        const plusButtons = screen.getAllByText('+');
        fireEvent.click(plusButtons[plusButtons.length - 1]!);
        expect(onLengthChange).toHaveBeenCalledWith(3);
    });

    it('calls onLengthChange(n-1) when − button clicked', () => {
        const onLengthChange = vi.fn();
        renderEditor([makeStep(), makeStep()], { onLengthChange });
        fireEvent.click(screen.getByText('−'));
        expect(onLengthChange).toHaveBeenCalledWith(1);
    });

    it('does not reduce below 1 when − clicked on single step', () => {
        const onLengthChange = vi.fn();
        renderEditor([makeStep()], { onLengthChange });
        fireEvent.click(screen.getByText('−'));
        expect(onLengthChange).toHaveBeenCalledWith(1);
    });

    it('calls onLengthChange(8) when the 8 preset clicked', () => {
        const onLengthChange = vi.fn();
        renderEditor([makeStep(), makeStep()], { onLengthChange });
        fireEvent.click(screen.getByText('8'));
        expect(onLengthChange).toHaveBeenCalledWith(8);
    });

    it('renders preset length buttons 4, 8, 16, 32', () => {
        renderEditor([makeStep()]);
        expect(screen.getByText('4')).toBeInTheDocument();
        expect(screen.getByText('8')).toBeInTheDocument();
        expect(screen.getByText('16')).toBeInTheDocument();
        expect(screen.getByText('32')).toBeInTheDocument();
    });
});

describe('StepPatternEditor — step toggle (right-click)', () => {
    it('toggles step.active on contextMenu without painting velocity or starting a stroke (override true)', () => {
        withStepRect(() => {
            const step = makeStep({ active: true, velocity: 127, velocityOverride: true });
            const onStepChange = vi.fn();
            const onStrokeStart = vi.fn();
            const onStrokeEnd = vi.fn();
            renderEditor([step], { onStepChange, onStrokeStart, onStrokeEnd });

            const step1 = screen.getByRole('button', { name: 'Step 1' });
            fireEvent.pointerDown(step1, { button: 2, clientY: 38 });
            fireEvent.contextMenu(step1, { button: 2 });
            fireEvent.pointerUp(step1, { button: 2 });

            expect(onStepChange).toHaveBeenCalledTimes(1);
            expect(onStepChange).toHaveBeenCalledWith(0, { ...step, active: false });
            expect(onStepChange.mock.calls[0]?.[2]).toBeUndefined();
            expect(onStrokeStart).not.toHaveBeenCalled();
            expect(onStrokeEnd).not.toHaveBeenCalled();
        });
    });

    it('preserves default velocity and velocityOverride false on right-click toggle', () => {
        withStepRect(() => {
            const step = makeStep({ active: true, velocity: 100, velocityOverride: false });
            const onStepChange = vi.fn();
            const onStrokeStart = vi.fn();
            const onStrokeEnd = vi.fn();
            renderEditor([step], { onStepChange, onStrokeStart, onStrokeEnd });

            const step1 = screen.getByRole('button', { name: 'Step 1' });
            fireEvent.pointerDown(step1, { button: 2, clientY: 38 });
            fireEvent.contextMenu(step1, { button: 2 });
            fireEvent.pointerUp(step1, { button: 2 });

            expect(onStepChange).toHaveBeenCalledTimes(1);
            expect(onStepChange).toHaveBeenCalledWith(0, { ...step, active: false });
            expect(onStepChange.mock.calls[0]?.[2]).toBeUndefined();
            expect(onStrokeStart).not.toHaveBeenCalled();
            expect(onStrokeEnd).not.toHaveBeenCalled();
        });
    });

    it('restores active, velocity, and override across two consecutive right-clicks', () => {
        withStepRect(() => {
            const step = makeStep({ active: true, velocity: 127, velocityOverride: true });
            const onStepChange = vi.fn();
            const onStrokeStart = vi.fn();
            const onStrokeEnd = vi.fn();
            render(
                <StatefulStepPatternEditor
                    initialSteps={[step]}
                    onStepChange={onStepChange}
                    onStrokeStart={onStrokeStart}
                    onStrokeEnd={onStrokeEnd}
                />
            );

            const step1 = screen.getByRole('button', { name: 'Step 1' });
            fireEvent.pointerDown(step1, { button: 2, clientY: 38 });
            fireEvent.contextMenu(step1, { button: 2 });
            fireEvent.pointerUp(step1, { button: 2 });

            fireEvent.pointerDown(step1, { button: 2, clientY: 38 });
            fireEvent.contextMenu(step1, { button: 2 });
            fireEvent.pointerUp(step1, { button: 2 });

            expect(onStepChange).toHaveBeenCalledTimes(2);
            expect(onStepChange).toHaveBeenNthCalledWith(1, 0, { ...step, active: false }, undefined);
            expect(onStepChange).toHaveBeenNthCalledWith(2, 0, { ...step, active: true }, undefined);
            expect(step1).toHaveAttribute('aria-pressed', 'true');
            expect(onStrokeStart).not.toHaveBeenCalled();
            expect(onStrokeEnd).not.toHaveBeenCalled();
        });
    });

    it.each([' ', 'Enter'])('preserves velocity when right-clicking off and toggling back on with %s', (key) => {
        withStepRect(() => {
            const step = makeStep({ active: true, velocity: 127, velocityOverride: true });
            const onStepChange = vi.fn();
            const onStrokeStart = vi.fn();
            const onStrokeEnd = vi.fn();
            render(
                <StatefulStepPatternEditor
                    initialSteps={[step]}
                    onStepChange={onStepChange}
                    onStrokeStart={onStrokeStart}
                    onStrokeEnd={onStrokeEnd}
                />
            );

            const step1 = screen.getByRole('button', { name: 'Step 1' });
            fireEvent.pointerDown(step1, { button: 2, clientY: 38 });
            fireEvent.contextMenu(step1, { button: 2 });
            fireEvent.pointerUp(step1, { button: 2 });

            fireEvent.keyDown(step1, { key });

            expect(onStepChange).toHaveBeenCalledTimes(2);
            expect(onStepChange).toHaveBeenNthCalledWith(1, 0, { ...step, active: false }, undefined);
            expect(onStepChange).toHaveBeenNthCalledWith(2, 0, { ...step, active: true }, undefined);
            expect(step1).toHaveAttribute('aria-pressed', 'true');
            expect(onStrokeStart).not.toHaveBeenCalled();
            expect(onStrokeEnd).not.toHaveBeenCalled();
        });
    });

    it.each([
        ['right-click', 2],
        ['middle-click', 1],
    ])('does not start a drag stroke on %s pointerDown across steps', (_label, button) => {
        withStepRect(() => {
            const onStepChange = vi.fn();
            const onStrokeStart = vi.fn();
            const onStrokeEnd = vi.fn();
            renderEditor([makeStep({ velocity: 127, velocityOverride: true }), makeStep({ velocity: 80 })], {
                onStepChange,
                onStrokeStart,
                onStrokeEnd,
            });

            const step1 = screen.getByRole('button', { name: 'Step 1' });
            const step2 = screen.getByRole('button', { name: 'Step 2' });
            fireEvent.pointerDown(step1, { button, clientY: 38 });
            fireEvent.pointerEnter(step2, { clientY: 30 });
            fireEvent.pointerUp(step2, { button });

            expect(onStrokeStart).not.toHaveBeenCalled();
            expect(onStrokeEnd).not.toHaveBeenCalled();
            expect(onStepChange).not.toHaveBeenCalled();
        });
    });

    it('treats Ctrl+left-click on macOS as a context-menu toggle without painting', () => {
        withNavigatorPlatform('MacIntel', () => {
            withStepRect(() => {
                const step = makeStep({ active: true, velocity: 127, velocityOverride: true });
                const onStepChange = vi.fn();
                const onStrokeStart = vi.fn();
                const onStrokeEnd = vi.fn();
                renderEditor([step], { onStepChange, onStrokeStart, onStrokeEnd });

                const step1 = screen.getByRole('button', { name: 'Step 1' });
                fireEvent.pointerDown(step1, { button: 0, ctrlKey: true, clientY: 38 });
                fireEvent.contextMenu(step1, { button: 0, ctrlKey: true });
                fireEvent.pointerUp(step1, { button: 0, ctrlKey: true });

                expect(onStepChange).toHaveBeenCalledTimes(1);
                expect(onStepChange).toHaveBeenCalledWith(0, { ...step, active: false });
                expect(onStepChange.mock.calls[0]?.[2]).toBeUndefined();
                expect(onStrokeStart).not.toHaveBeenCalled();
                expect(onStrokeEnd).not.toHaveBeenCalled();
            });
        });
    });

    it('keeps Ctrl+left-click as a primary velocity stroke on non-Mac platforms', () => {
        withNavigatorPlatform('Win32', () => {
            withStepRect(() => {
                const onStepChange = vi.fn();
                const onStrokeStart = vi.fn();
                const onStrokeEnd = vi.fn();
                renderEditor([makeStep({ velocity: 100, velocityOverride: false })], {
                    onStepChange,
                    onStrokeStart,
                    onStrokeEnd,
                });

                const step1 = screen.getByRole('button', { name: 'Step 1' });
                fireEvent.pointerDown(step1, { button: 0, ctrlKey: true, clientY: 10 });
                fireEvent.pointerUp(step1, { button: 0, ctrlKey: true });

                expect(onStrokeStart).toHaveBeenCalledTimes(1);
                expect(onStepChange).toHaveBeenCalledTimes(1);
                expect(onStepChange).toHaveBeenCalledWith(
                    0,
                    expect.objectContaining({ velocity: 95, velocityOverride: true }),
                    { stroke: true }
                );
                expect(onStrokeEnd).toHaveBeenCalledTimes(1);
            });
        });
    });

    it('paints both steps inside one stroke group on primary drag', () => {
        withStepRect(() => {
            const onStepChange = vi.fn();
            const onStrokeStart = vi.fn();
            const onStrokeEnd = vi.fn();
            renderEditor([makeStep(), makeStep()], { onStepChange, onStrokeStart, onStrokeEnd });

            const step1 = screen.getByRole('button', { name: 'Step 1' });
            const step2 = screen.getByRole('button', { name: 'Step 2' });
            fireEvent.pointerDown(step1, { button: 0, clientY: 10 });
            fireEvent.pointerEnter(step2, { clientY: 30 });
            fireEvent.pointerUp(step2, { button: 0 });

            expect(onStrokeStart).toHaveBeenCalledTimes(1);
            expect(onStepChange).toHaveBeenCalledTimes(2);
            expect(onStepChange).toHaveBeenNthCalledWith(
                1,
                0,
                expect.objectContaining({ velocity: 95, velocityOverride: true }),
                { stroke: true }
            );
            expect(onStepChange).toHaveBeenNthCalledWith(
                2,
                1,
                expect.objectContaining({ velocity: 32, velocityOverride: true }),
                { stroke: true }
            );
            expect(onStrokeEnd).toHaveBeenCalledTimes(1);
        });
    });

    it('ends an active primary stroke when contextMenu fires so later pointerEnter does not paint', () => {
        withStepRect(() => {
            const onStepChange = vi.fn();
            const onStrokeStart = vi.fn();
            const onStrokeEnd = vi.fn();
            renderEditor([makeStep(), makeStep()], { onStepChange, onStrokeStart, onStrokeEnd });

            const step1 = screen.getByRole('button', { name: 'Step 1' });
            const step2 = screen.getByRole('button', { name: 'Step 2' });
            fireEvent.pointerDown(step1, { button: 0, clientY: 10 });
            fireEvent.contextMenu(step2, { button: 2 });
            fireEvent.pointerEnter(step2, { clientY: 30 });

            expect(onStrokeStart).toHaveBeenCalledTimes(1);
            expect(onStrokeEnd).toHaveBeenCalledTimes(1);
            expect(onStepChange).toHaveBeenCalledTimes(2);
            expect(onStepChange).toHaveBeenNthCalledWith(
                1,
                0,
                expect.objectContaining({ velocity: 95, velocityOverride: true }),
                { stroke: true }
            );
            expect(onStepChange).toHaveBeenNthCalledWith(2, 1, expect.objectContaining({ active: false }));
            expect(onStepChange.mock.calls[1]?.[2]).toBeUndefined();
        });
    });
});

describe('StepPatternEditor — octave badge', () => {
    it('renders octave badge +1 when octaveOffset is 1', () => {
        renderEditor([makeStep({ octaveOffset: 1 })]);
        expect(screen.getByText('+1')).toBeInTheDocument();
    });

    it('renders octave badge -2 when octaveOffset is -2', () => {
        renderEditor([makeStep({ octaveOffset: -2 })]);
        expect(screen.getByText('-2')).toBeInTheDocument();
    });

    it('does not render octave badge when octaveOffset is 0', () => {
        renderEditor([makeStep({ octaveOffset: 0 })]);
        expect(screen.queryByText('+0')).toBeNull();
    });

    it('cycles octave when badge clicked (1 → 2)', () => {
        const onStepChange = vi.fn();
        renderEditor([makeStep({ octaveOffset: 1 })], { onStepChange });
        fireEvent.click(screen.getByText('+1'));
        expect(onStepChange).toHaveBeenCalledWith(0, expect.objectContaining({ octaveOffset: 2 }));
    });

    it('wraps octave from +2 back to -2', () => {
        const onStepChange = vi.fn();
        renderEditor([makeStep({ octaveOffset: 2 })], { onStepChange });
        fireEvent.click(screen.getByText('+2'));
        expect(onStepChange).toHaveBeenCalledWith(0, expect.objectContaining({ octaveOffset: -2 }));
    });

    it('is a named native button beside the step cell, not nested inside it', () => {
        renderEditor([makeStep({ octaveOffset: 1 })]);
        const badge = screen.getByRole('button', { name: 'Step 1 octave +1' });
        // A native button is what makes Enter and Space activate it.
        expect(badge.tagName).toBe('BUTTON');
        expect(screen.getByRole('button', { name: 'Step 1' })).not.toContainElement(badge);
    });

    it('does not start a velocity paint stroke when the badge is pressed', () => {
        // jsdom lays nothing out; a cell with height is what lets a press paint.
        const rect = vi
            .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
            .mockReturnValue(new DOMRect(0, 0, 20, 40));
        try {
            const onStepChange = vi.fn();
            renderEditor([makeStep({ octaveOffset: 1 })], { onStepChange });

            fireEvent.pointerDown(screen.getByRole('button', { name: 'Step 1 octave +1' }), { clientY: 10 });
            expect(onStepChange).not.toHaveBeenCalled();

            fireEvent.pointerDown(screen.getByRole('button', { name: 'Step 1' }), { clientY: 10 });
            expect(onStepChange).toHaveBeenCalledWith(0, expect.objectContaining({ velocityOverride: true }), {
                stroke: true,
            });
        } finally {
            rect.mockRestore();
        }
    });
});

describe('StepPatternEditor — ratchet indicator', () => {
    it('shows ×2 ratchet indicator when ratchet > 1', () => {
        renderEditor([makeStep({ ratchet: 2 })]);
        expect(screen.getByText('×2')).toBeInTheDocument();
    });

    it('does not show ratchet indicator when ratchet === 1', () => {
        renderEditor([makeStep({ ratchet: 1 })]);
        expect(screen.queryByText('×1')).toBeNull();
    });
});

describe('StepPatternEditor — add step button', () => {
    it('renders a + button to add steps', () => {
        renderEditor([makeStep()]);
        // The add-step button is the one with "+" text that's NOT in the length control row.
        const plusButtons = screen.getAllByText('+');
        expect(plusButtons.length).toBeGreaterThanOrEqual(2);
    });

    it('calls onLengthChange(N+1) when add-step clicked', () => {
        const onLengthChange = vi.fn();
        renderEditor([makeStep(), makeStep()], { onLengthChange });
        // The first + button is the add-step one (the second is in length control).
        const plusButtons = screen.getAllByText('+');
        fireEvent.click(plusButtons[0]!);
        expect(onLengthChange).toHaveBeenCalledWith(3);
    });
});

describe('StepPatternEditor — note selector and step type controls', () => {
    it('renders the note selector with legible sizing, full-opacity muted foreground, usable target, and cycles next → previous', () => {
        const onStepChange = vi.fn();
        renderEditor([makeStep({ noteSelector: { type: 'next' } })], { onStepChange });

        const selector = screen.getByRole('button', { name: 'Step 1 note selector' });
        expect(selector).toHaveTextContent('→');
        expect(selector.querySelector('.text-nano')).not.toBeNull();
        expect(selector.className).toContain('text-muted-foreground');
        expect(selector.className).not.toContain('text-[6px]');
        expect(selector.className).not.toContain('text-muted-foreground/50');
        expect(selector.className).not.toContain('text-muted-foreground/40');
        expect(selector.className).toContain('min-h-6');
        expect(selector.className).toContain('w-full');

        fireEvent.click(selector);
        expect(onStepChange).toHaveBeenCalledWith(0, expect.objectContaining({ noteSelector: { type: 'previous' } }));
    });

    it('renders the step type button with legible sizing, full-opacity muted foreground, usable target, and cycles note → rest', () => {
        const onStepChange = vi.fn();
        renderEditor([makeStep({ stepType: 'note' }), makeStep({ stepType: 'note' })], {
            currentStep: 1,
            onStepChange,
        });

        const step1Type = screen.getByRole('button', { name: 'Step 1 type' });
        expect(step1Type).toHaveTextContent('1');
        expect(step1Type).toHaveTextContent('♪');
        expect(step1Type.querySelectorAll('.text-nano')).toHaveLength(2);
        expect(step1Type.className).toContain('text-muted-foreground');
        expect(step1Type.className).not.toContain('text-[6px]');
        expect(step1Type.className).not.toContain('text-muted-foreground/40');
        expect(step1Type.className).toContain('min-h-6');
        expect(step1Type.className).toContain('w-full');

        const step2Type = screen.getByRole('button', { name: 'Step 2 type' });
        expect(step2Type.className).toContain('text-[var(--color-accent-peach)]');

        fireEvent.click(step1Type);
        expect(onStepChange).toHaveBeenCalledWith(0, expect.objectContaining({ stepType: 'rest' }));
    });

    it('dims only the velocity bar on a disabled step while keeping note selector and step type legible and clickable', () => {
        const onStepChange = vi.fn();
        renderEditor([makeStep({ active: false, noteSelector: { type: 'next' }, stepType: 'note' })], {
            onStepChange,
        });

        const selector = screen.getByRole('button', { name: 'Step 1 note selector' });
        const stepType = screen.getByRole('button', { name: 'Step 1 type' });
        const velocityBar = screen.getByRole('button', { name: 'Step 1' });

        expect(velocityBar.style.opacity).toBe('0.2');

        let ancestor: HTMLElement | null = selector;
        while (ancestor) {
            expect(ancestor.style.opacity).not.toBe('0.2');
            ancestor = ancestor.parentElement;
        }

        ancestor = stepType;
        while (ancestor) {
            expect(ancestor.style.opacity).not.toBe('0.2');
            ancestor = ancestor.parentElement;
        }

        fireEvent.click(selector);
        expect(onStepChange).toHaveBeenCalledWith(0, expect.objectContaining({ noteSelector: { type: 'previous' } }));

        fireEvent.click(stepType);
        expect(onStepChange).toHaveBeenCalledWith(0, expect.objectContaining({ stepType: 'rest' }));
    });
});
