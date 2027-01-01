import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { PlaybackSegmentedChoice } from '../PlaybackSegmentedChoice';

const CHOICES = [
    { value: 'sip', label: 'SIP' },
    { value: 'pfl', label: 'PFL' },
];

const renderChoice = (value: string, onChoose: (next: string) => void = () => undefined) =>
    render(<PlaybackSegmentedChoice label="Solo mode" choices={CHOICES} value={value} onChoose={onChoose} />);

describe('PlaybackSegmentedChoice', () => {
    it('puts only the checked choice in the Tab order', () => {
        renderChoice('pfl');
        expect(screen.getByRole('radio', { name: 'PFL' })).toHaveAttribute('tabindex', '0');
        expect(screen.getByRole('radio', { name: 'SIP' })).toHaveAttribute('tabindex', '-1');
    });

    it('keeps the first choice reachable when the value names none', () => {
        renderChoice('afl');
        expect(screen.getByRole('radio', { name: 'SIP' })).toHaveAttribute('tabindex', '0');
        expect(screen.queryByRole('radio', { checked: true })).not.toBeInTheDocument();
    });

    it('leaves other keys alone', () => {
        const onChoose = vi.fn();
        renderChoice('sip', onChoose);
        expect(fireEvent.keyDown(screen.getByRole('radio', { name: 'SIP' }), { key: 'Tab' })).toBe(true);
        expect(onChoose).not.toHaveBeenCalled();
    });
});
