import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { AuditionOutputControl } from '../AuditionOutputControl';

describe('AuditionOutputControl', () => {
    it('presents the supplied selection and reports the selected pair', () => {
        const onChange = vi.fn();
        render(<AuditionOutputControl output="main" availability="available" onChange={onChange} />);
        const output = screen.getByRole('combobox', { name: 'Audition output' });
        expect(output).toHaveValue('main');
        fireEvent.change(output, { target: { value: 'cue' } });
        expect(onChange).toHaveBeenCalledExactlyOnceWith('cue');
    });

    it('keeps unavailable Cue selected with a persistent native reason', () => {
        render(<AuditionOutputControl output="cue" availability="native" onChange={vi.fn()} />);
        const output = screen.getByRole('combobox', { name: 'Audition output' });
        expect(output).toHaveValue('cue');
        expect(screen.getByRole('option', { name: 'Cue 3/4' })).toBeDisabled();
        expect(output).toHaveAccessibleDescription('Cue is unavailable while native playback owns the output.');
    });

    it('names the output select as the control of its label', () => {
        render(<AuditionOutputControl output="main" availability="available" onChange={vi.fn()} />);

        const output = screen.getByRole('combobox', { name: 'Audition output' });
        expect(output.id).not.toBe('');
        expect(screen.getByText('Audition output')).toHaveAttribute('for', output.id);
    });
});
