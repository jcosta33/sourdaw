import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { ClipWaveformPreview } from '../ClipWaveformPreview';

describe('ClipWaveformPreview', () => {
    const baseProps = {
        peaks: [0.2, 0.8, 0.5, 0.9, 0.3],
        clipColor: 'oklch(0.62 0.13 293)',
        startBeat: 4,
        endBeat: 12,
        fadeInBeats: 1,
        fadeOutBeats: 2,
        trimStartOffsetBeats: 2,
        sourceTotalBeats: 12,
        trimStartMin: 0,
        trimStartMax: 11,
        trimEndMin: 5,
        trimEndMax: 20,
        ariaLabel: 'Verse Vocal: fade in 1 beat, fade out 2 beats',
    };

    it('renders SVG with viewBox 0 0 228 84 and dimmed plus active waveform paths when peaks are provided', () => {
        const { container } = render(<ClipWaveformPreview {...baseProps} />);

        const svg = screen.getByRole('img', { name: baseProps.ariaLabel });
        expect(svg).toHaveAttribute('viewBox', '0 0 228 84');
        expect(container.querySelectorAll('path')).toHaveLength(3);
    });

    it('renders fade and trim handles without waveform paths when peaks are null', () => {
        const { container } = render(<ClipWaveformPreview {...baseProps} peaks={null} />);

        expect(screen.getByRole('img', { name: baseProps.ariaLabel })).toBeInTheDocument();
        expect(container.querySelectorAll('path')).toHaveLength(1);
        expect(container.querySelector('[data-handle="fadeIn"]')).not.toBeNull();
        expect(container.querySelector('[data-handle="fadeOut"]')).not.toBeNull();
        expect(container.querySelector('[data-handle="trimStart"]')).not.toBeNull();
        expect(container.querySelector('[data-handle="trimEnd"]')).not.toBeNull();
    });

    it('previews during fade-in handle drag and commits once on release', () => {
        const onFadeInPreview = vi.fn();
        const onFadeInCommit = vi.fn();
        const { container } = render(
            <ClipWaveformPreview {...baseProps} onFadeInPreview={onFadeInPreview} onFadeInCommit={onFadeInCommit} />
        );

        const svg = screen.getByRole('img', { name: baseProps.ariaLabel });
        const handle = container.querySelector('[data-handle="fadeIn"]');
        if (handle === null) {
            throw new Error('Expected fadeIn handle');
        }

        fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 50 });
        fireEvent.pointerMove(svg, { pointerId: 1, clientX: 69 });
        expect(onFadeInPreview).toHaveBeenCalledWith(2);
        expect(onFadeInCommit).not.toHaveBeenCalled();

        fireEvent.pointerUp(svg, { pointerId: 1, clientX: 69 });
        expect(onFadeInCommit).toHaveBeenCalledExactlyOnceWith(2);
    });

    it('previews and commits fade-out, trim-start, and trim-end handles', () => {
        const onFadeOutPreview = vi.fn();
        const onFadeOutCommit = vi.fn();
        const onTrimStartPreview = vi.fn();
        const onTrimStartCommit = vi.fn();
        const onTrimEndPreview = vi.fn();
        const onTrimEndCommit = vi.fn();
        const { container } = render(
            <ClipWaveformPreview
                {...baseProps}
                onFadeOutPreview={onFadeOutPreview}
                onFadeOutCommit={onFadeOutCommit}
                onTrimStartPreview={onTrimStartPreview}
                onTrimStartCommit={onTrimStartCommit}
                onTrimEndPreview={onTrimEndPreview}
                onTrimEndCommit={onTrimEndCommit}
            />
        );

        const svg = screen.getByRole('img', { name: baseProps.ariaLabel });
        const fadeOut = container.querySelector('[data-handle="fadeOut"]');
        const trimStart = container.querySelector('[data-handle="trimStart"]');
        const trimEnd = container.querySelector('[data-handle="trimEnd"]');
        if (fadeOut === null || trimStart === null || trimEnd === null) {
            throw new Error('Expected handles');
        }

        fireEvent.pointerDown(fadeOut, { button: 0, pointerId: 1, clientX: 150 });
        fireEvent.pointerMove(svg, { pointerId: 1, clientX: 131 });
        expect(onFadeOutPreview).toHaveBeenCalledWith(3);
        fireEvent.pointerUp(svg, { pointerId: 1, clientX: 131 });
        expect(onFadeOutCommit).toHaveBeenCalledExactlyOnceWith(3);

        fireEvent.pointerDown(trimStart, { button: 0, pointerId: 2, clientX: 38 });
        fireEvent.pointerMove(svg, { pointerId: 2, clientX: 57 });
        expect(onTrimStartPreview).toHaveBeenCalledWith(5);
        fireEvent.pointerUp(svg, { pointerId: 2, clientX: 57 });
        expect(onTrimStartCommit).toHaveBeenCalledExactlyOnceWith(5);

        fireEvent.pointerDown(trimEnd, { button: 0, pointerId: 3, clientX: 190 });
        fireEvent.pointerMove(svg, { pointerId: 3, clientX: 209 });
        expect(onTrimEndPreview).toHaveBeenCalledWith(13);
        fireEvent.pointerUp(svg, { pointerId: 3, clientX: 209 });
        expect(onTrimEndCommit).toHaveBeenCalledExactlyOnceWith(13);
    });

    it('cancels preview without committing on pointerCancel', () => {
        const onFadeInCommit = vi.fn();
        const onPreviewCancel = vi.fn();
        const { container } = render(
            <ClipWaveformPreview {...baseProps} onFadeInCommit={onFadeInCommit} onPreviewCancel={onPreviewCancel} />
        );

        const svg = screen.getByRole('img', { name: baseProps.ariaLabel });
        const handle = container.querySelector('[data-handle="fadeIn"]');
        if (handle === null) {
            throw new Error('Expected fadeIn handle');
        }

        fireEvent.pointerDown(handle, { button: 0, pointerId: 4, clientX: 50 });
        fireEvent.pointerMove(svg, { pointerId: 4, clientX: 70 });
        fireEvent.pointerCancel(svg, { pointerId: 4 });

        expect(onPreviewCancel).toHaveBeenCalledTimes(1);
        expect(onFadeInCommit).not.toHaveBeenCalled();
    });

    it('orders fade handles after trim handles and keeps trim hit rects below the top 16px band', () => {
        const { container } = render(
            <ClipWaveformPreview {...baseProps} fadeInBeats={0} fadeOutBeats={0} trimStartOffsetBeats={0} />
        );

        const trimStartHit = container.querySelector('[data-handle="trimStart"] rect');
        const trimEndHit = container.querySelector('[data-handle="trimEnd"] rect');
        expect(trimStartHit).toHaveAttribute('y', '16');
        expect(trimEndHit).toHaveAttribute('y', '16');

        const handles = Array.from(container.querySelectorAll('[data-handle]')).map((el) =>
            el.getAttribute('data-handle')
        );
        expect(handles).toEqual(['trimStart', 'trimEnd', 'fadeIn', 'fadeOut']);
    });
});
