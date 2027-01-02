import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GrandBouleStringsScreen } from '../GrandBouleStringsScreen';

function baseProps() {
    return {
        deviceId: 'dev-1',
        activeNotes: new Map<number, number>(),
        lastNote: { midiNote: 60, velocity: 84 },
        engineReady: true,
        stretchAmount: 1,
        temperament: 3 as const,
        sustain: 0.76,
        sustainThreshold: 0.15,
        analyser: null,
        sampleRate: 48_000,
        onPreviewNote: vi.fn(),
        onPreviewHoldChange: vi.fn(),
    };
}

describe('GrandBouleStringsScreen', () => {
    beforeEach(() => {
        vi.spyOn(SVGSVGElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, 584));
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('renders caption, axis, octave labels, toggle, legend, and Classic Miche C4 last-note readout', () => {
        render(<GrandBouleStringsScreen {...baseProps()} />);

        expect(screen.getByText('Each string is as long as its key rings, down to \u221260 dB')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Strings' })).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByRole('button', { name: 'Spectrum' })).toHaveAttribute('aria-pressed', 'false');
        for (const tick of ['0', '5', '10', '15 s']) {
            expect(screen.getByText(tick)).toBeInTheDocument();
        }
        for (const label of ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8']) {
            expect(screen.getAllByText(label).length).toBeGreaterThanOrEqual(1);
        }

        expect(screen.getByText('Playing')).toBeInTheDocument();
        expect(screen.getByText('After letting go, sustain at 76%')).toBeInTheDocument();
        expect(screen.getByText('While the key is held')).toBeInTheDocument();

        expect(screen.getAllByText('C4')).toHaveLength(2);
        expect(screen.getByText('Last note, velocity 84')).toBeInTheDocument();
        expect(screen.getByText('262.2 Hz')).toBeInTheDocument();
        expect(screen.getByText('+3.9 ct')).toBeInTheDocument();
        expect(screen.getByText('3')).toBeInTheDocument();
        expect(screen.getByText('10.8 s')).toBeInTheDocument();
        expect(screen.getByText('3.0 s')).toBeInTheDocument();
    });

    it('hides Last note readout when engine is idle or lastNote is null while keeping legend', () => {
        const { rerender } = render(<GrandBouleStringsScreen {...baseProps()} engineReady={false} />);
        expect(screen.queryByText(/Last note, velocity/)).not.toBeInTheDocument();
        expect(screen.getAllByText('C4')).toHaveLength(1);
        expect(screen.getByText('Playing')).toBeInTheDocument();

        rerender(<GrandBouleStringsScreen {...baseProps()} engineReady={true} lastNote={null} />);
        expect(screen.queryByText(/Last note, velocity/)).not.toBeInTheDocument();
        expect(screen.getAllByText('C4')).toHaveLength(1);
        expect(screen.getByText('While the key is held')).toBeInTheDocument();
    });

    it('auditions notes via pointer down and releases via pointerup, blur, and lostpointercapture', () => {
        const release = vi.fn();
        const props = baseProps();
        props.onPreviewNote.mockReturnValue(release);
        render(<GrandBouleStringsScreen {...props} />);

        const svg = screen.getByRole('img', { name: 'Ring time of all 88 keys. Click a key to hear it.' });
        // C4 is key 40: y in [270, 276]
        fireEvent.pointerDown(svg, { pointerId: 1, clientX: 35, clientY: 273 });
        expect(props.onPreviewNote).toHaveBeenCalledWith(60, 0.8);
        expect(props.onPreviewHoldChange).toHaveBeenCalledWith(true);

        fireEvent.pointerUp(svg, { pointerId: 1 });
        expect(release).toHaveBeenCalledTimes(1);
        expect(props.onPreviewHoldChange).toHaveBeenLastCalledWith(false);

        fireEvent.pointerDown(svg, { pointerId: 2, clientX: 35, clientY: 273 });
        fireEvent.blur(window);
        expect(release).toHaveBeenCalledTimes(2);

        fireEvent.pointerDown(svg, { pointerId: 3, clientX: 35, clientY: 273 });
        fireEvent(svg, new PointerEvent('lostpointercapture', { bubbles: true, pointerId: 3 }));
        expect(release).toHaveBeenCalledTimes(3);
    });

    it('supports keyboard navigation and Space/Enter auditioning without repeats', () => {
        const release = vi.fn();
        const props = baseProps();
        props.onPreviewNote.mockReturnValue(release);
        render(<GrandBouleStringsScreen {...props} />);

        const keybed = screen.getByRole('slider', { name: 'Piano keyboard' });
        expect(keybed).toHaveAttribute('aria-valuenow', '40');
        expect(keybed).toHaveAttribute('aria-valuetext', 'C4');

        fireEvent.keyDown(keybed, { key: 'ArrowDown' });
        expect(keybed).toHaveAttribute('aria-valuenow', '41');
        expect(keybed).toHaveAttribute('aria-valuetext', 'C\u266F4');

        fireEvent.keyDown(keybed, { key: 'ArrowUp' });
        expect(keybed).toHaveAttribute('aria-valuenow', '40');

        fireEvent.keyDown(keybed, { key: 'Home' });
        expect(keybed).toHaveAttribute('aria-valuenow', '1');
        expect(keybed).toHaveAttribute('aria-valuetext', 'A0');

        fireEvent.keyDown(keybed, { key: 'End' });
        expect(keybed).toHaveAttribute('aria-valuenow', '88');
        expect(keybed).toHaveAttribute('aria-valuetext', 'C8');

        fireEvent.keyDown(keybed, { key: ' ', repeat: false });
        fireEvent.keyDown(keybed, { key: ' ', repeat: true });
        expect(props.onPreviewNote).toHaveBeenCalledTimes(1);
        expect(props.onPreviewNote).toHaveBeenCalledWith(108, 0.8);

        fireEvent.keyUp(keybed, { key: ' ' });
        expect(release).toHaveBeenCalledTimes(1);
    });

    it('toggles between Strings and Spectrum views and announces active notes', () => {
        const release = vi.fn();
        const props = baseProps();
        props.onPreviewNote.mockReturnValue(release);
        props.activeNotes = new Map([
            [60, 0.8],
            [64, 0.8],
        ]);
        render(<GrandBouleStringsScreen {...props} />);

        expect(screen.getByRole('status')).toHaveTextContent('Playing C4, E4');

        const svg = screen.getByRole('img', { name: 'Ring time of all 88 keys. Click a key to hear it.' });
        fireEvent.pointerDown(svg, { pointerId: 1, clientX: 35, clientY: 273 });

        fireEvent.click(screen.getByRole('button', { name: 'Spectrum' }));
        expect(release).toHaveBeenCalledTimes(1);
        expect(screen.getByRole('region', { name: 'Spectrum' })).toBeInTheDocument();
        expect(screen.getByText('No track analyser is available')).toBeInTheDocument();
        expect(screen.getByText('Track output')).toBeInTheDocument();
        expect(screen.getByText('15 s ago')).toBeInTheDocument();

        const spectrumKeybed = screen.getByRole('slider', { name: 'Piano keyboard' });
        fireEvent.keyDown(spectrumKeybed, { key: ' ', repeat: false });
        expect(props.onPreviewNote).toHaveBeenLastCalledWith(60, 0.8);
        fireEvent.keyUp(spectrumKeybed, { key: ' ' });
        expect(release).toHaveBeenCalledTimes(2);

        fireEvent.click(screen.getByRole('button', { name: 'Strings' }));
        expect(screen.getByRole('region', { name: 'Strings' })).toBeInTheDocument();
        expect(
            screen.getByRole('img', { name: 'Ring time of all 88 keys. Click a key to hear it.' })
        ).toBeInTheDocument();
    });
});
