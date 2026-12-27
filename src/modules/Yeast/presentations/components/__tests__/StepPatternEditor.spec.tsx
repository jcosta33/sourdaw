import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { createDefaultPattern } from '../../../models/ArpPattern';
import { StepPatternEditor } from '../StepPatternEditor';

describe('StepPatternEditor', () => {
    it('should render', () => {
        const steps = createDefaultPattern(4);
        render(<StepPatternEditor steps={steps} currentStep={0} onStepChange={vi.fn()} onLengthChange={vi.fn()} />);
        expect(screen.getByText(/steps: 4/i)).toBeInTheDocument();
    });

    it('keeps a forced-colours foot on the step being played only', () => {
        const steps = createDefaultPattern(4);
        render(<StepPatternEditor steps={steps} currentStep={0} onStepChange={vi.fn()} onLengthChange={vi.fn()} />);
        const column = (step: number) => screen.getByRole('button', { name: `Step ${step} type` }).parentElement;
        expect(column(1)).toHaveClass('daw-forced-on');
        expect(column(2)).not.toHaveClass('daw-forced-on');
    });
});
