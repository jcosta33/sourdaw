import { fireEvent, render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { FieldGroup, ToggleRow, VoiceKeyEditor } from '../preferencesShared';

describe('FieldGroup', () => {
    it('renders its label and children', () => {
        render(
            <FieldGroup label="Buffer Size">
                <span>256 samples</span>
            </FieldGroup>
        );

        expect(screen.getByText('Buffer Size')).toBeInTheDocument();
        expect(screen.getByText('256 samples')).toBeInTheDocument();
    });
});

describe('ToggleRow', () => {
    it('reflects the current value via aria-checked', () => {
        render(<ToggleRow label="Colorblind Mode" value={true} onChange={vi.fn()} />);

        expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
    });

    it('calls onChange with the inverted value when clicked', () => {
        const onChange = vi.fn();
        render(<ToggleRow label="Colorblind Mode" value={false} onChange={onChange} />);

        fireEvent.click(screen.getByRole('switch'));

        expect(onChange).toHaveBeenCalledWith(true);
    });

    it('calls onChange(false) when currently on and clicked', () => {
        const onChange = vi.fn();
        render(<ToggleRow label="Colorblind Mode" value={true} onChange={onChange} />);

        fireEvent.click(screen.getByRole('switch'));

        expect(onChange).toHaveBeenCalledWith(false);
    });

    it('describes the switch with the text under it', () => {
        render(<ToggleRow label="Colorblind Mode" description="No effect yet." value={true} onChange={vi.fn()} />);

        expect(screen.getByRole('switch')).toHaveAccessibleDescription('No effect yet.');
    });
});

describe('VoiceKeyEditor', () => {
    // The literal accessible-name contract the browser display-scale E2E
    // addresses: the uppercased key plus the visible change/voice hint.
    const idleCaptureName = 'Voice command key V — Click to change — hold to activate voice input';

    it('names the capture button with the uppercased key and the change/voice hint', () => {
        render(<VoiceKeyEditor currentKey="v" onChange={vi.fn()} />);

        expect(screen.getByRole('button', { name: idleCaptureName })).toBeInTheDocument();
    });

    it('draws the key as a recessed well with an edge under forced colours', () => {
        render(<VoiceKeyEditor currentKey="v" onChange={vi.fn()} />);

        const capture = screen.getByRole('button', { name: idleCaptureName });
        expect(capture).toHaveClass('daw-recess', 'forced-colors:outline-solid');
        expect(capture).not.toHaveClass('bg-surface-overlay');
    });

    it('enters listening mode when the capture button is clicked', () => {
        render(<VoiceKeyEditor currentKey="v" onChange={vi.fn()} />);

        fireEvent.click(screen.getByRole('button', { name: idleCaptureName }));

        expect(screen.getByRole('button', { name: 'Press a key...' })).toBeInTheDocument();
        expect(screen.getByText('Listening for keypress')).toBeInTheDocument();
    });

    it('captures the next single-character keydown and calls onChange with it lowercased', () => {
        const onChange = vi.fn();
        render(<VoiceKeyEditor currentKey="v" onChange={onChange} />);

        fireEvent.click(screen.getByRole('button', { name: idleCaptureName }));
        fireEvent.keyDown(window, { key: 'K' });

        expect(onChange).toHaveBeenCalledWith('k');
        expect(screen.getByRole('button', { name: idleCaptureName })).toBeInTheDocument();
    });

    it('exits listening mode without calling onChange for multi-character keys (e.g. Shift)', () => {
        const onChange = vi.fn();
        render(<VoiceKeyEditor currentKey="v" onChange={onChange} />);

        fireEvent.click(screen.getByRole('button', { name: idleCaptureName }));
        fireEvent.keyDown(window, { key: 'Shift' });

        expect(onChange).not.toHaveBeenCalled();
        expect(screen.getByRole('button', { name: idleCaptureName })).toBeInTheDocument();
    });
});
