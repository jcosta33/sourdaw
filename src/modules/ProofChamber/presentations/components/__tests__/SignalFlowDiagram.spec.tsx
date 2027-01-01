import { render, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { DEFAULT_PARAMS, type ProofChamberEngineState } from '../../../models/ProofChamberState';
import { SignalFlowDiagram } from '../SignalFlowDiagram';

function renderDiagram(overrides: Partial<ProofChamberEngineState> = {}) {
    const params: ProofChamberEngineState = {
        ...DEFAULT_PARAMS,
        predelay: 40,
        size: 1,
        earlyLateBalance: 0.6,
        decay: 0.85,
        damping: 0.2,
        diffusion: 0.9,
        modDepth: 0.4,
        ...overrides,
    };
    return render(<SignalFlowDiagram params={params} />);
}

function directText(node: Element): string {
    let text = '';
    for (const child of node.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) {
            text += child.textContent ?? '';
        }
    }
    return text;
}

function labelsOf(container: HTMLElement): string[] {
    return Array.from(container.querySelectorAll('svg text'), directText);
}

describe('SignalFlowDiagram', () => {
    it('draws the Plate figure-8 halves, first-pass timings, taps, and semantic tokens', () => {
        const { container } = renderDiagram({ algorithm: 'plate' });
        const svg = within(container).getByRole('img', {
            name: 'Two tank halves feeding each other over time, with both outputs',
        });
        const labels = labelsOf(container);
        const markup = svg.outerHTML;

        expect(labels).toContain('Left out');
        expect(labels).toContain('Right out');
        expect(labels).toContain('Left half');
        expect(labels).toContain('Right half');
        expect(labels).toContain('Input');
        expect(labels).toContain('23 ±0.1 ms');
        expect(labels).toContain('Delay 150 ms');
        expect(labels).toContain('Diffuser 60 ms');
        expect(labels).toContain('×0.850');
        expect(container.firstElementChild?.className).toContain('[--color-screen:var(--color-card-floor)]');
        expect(markup).toContain('var(--color-part-orange)');
        expect(markup).toContain('var(--color-part-steel)');
        expect(markup).toContain('var(--color-part-lavender)');
        expect(markup).toContain('var(--color-part-ivory)');
        const grads = Array.from(svg.querySelectorAll('linearGradient'));
        expect(grads.length).toBeGreaterThan(0);
        for (const grad of grads) {
            expect(Number(grad.getAttribute('x1'))).toBeLessThan(Number(grad.getAttribute('x2')));
        }
    });

    it('closes the input, holds gain at 1.000, and suppresses shimmer when Plate Freeze is active', () => {
        const { container } = renderDiagram({ algorithm: 'plate', freeze: true, shimmer: true });
        const labels = labelsOf(container);

        expect(labels).toContain('Input closed');
        expect(labels).not.toContain('Input');
        expect(labels).toContain('×1.000');
        expect(labels).not.toContain('+12');
        expect(labels).not.toContain('+7');
    });

    it('draws Shimmer semitone labels and red shimmer lines for octave and fifth', () => {
        const octave = renderDiagram({ algorithm: 'plate', shimmer: true, shimmerPitch: 1 });
        expect(labelsOf(octave.container)).toContain('+12');
        expect(octave.container.querySelector('svg')?.outerHTML).toContain('var(--color-part-red)');

        const fifth = renderDiagram({ algorithm: 'plate', shimmer: true, shimmerPitch: 0 });
        expect(labelsOf(fifth.container)).toContain('+7');
    });

    it('draws 8 or 16 prime delay lines with Sway rates for FDN 8 and FDN 16', () => {
        const fdn8 = renderDiagram({ algorithm: 'fdn-8', decay: 0.5 });
        const fdn8Labels = labelsOf(fdn8.container);
        expect(fdn8Labels).toContain('Sway');
        expect(fdn8Labels.filter((text) => text.endsWith(' Hz'))).toHaveLength(8);
        expect(fdn8Labels.filter((text) => text.endsWith(' ms') && text !== '500 ms')).toHaveLength(8);

        const fdn16 = renderDiagram({ algorithm: 'fdn-16', decay: 0.5, modDepth: 0 });
        const fdn16Labels = labelsOf(fdn16.container);
        expect(fdn16Labels.filter((text) => text.endsWith(' Hz'))).toHaveLength(16);
        const swayRateNode = Array.from(fdn16.container.querySelectorAll('svg text')).find(
            (node) => node.textContent === '0.7 Hz'
        );
        expect(swayRateNode).toHaveAttribute('opacity', '0.5');
    });

    it('draws Spring frequency dispersion axes and Reverse In/Out windowing', () => {
        const spring = renderDiagram({ algorithm: 'spring' });
        const springSvg = within(spring.container).getByRole('img', {
            name: 'Echoes along one spring by frequency and time, with both outputs',
        });
        const springLabels = labelsOf(spring.container);
        expect(springLabels).toContain('5 kHz');
        expect(springLabels).toContain('20 kHz');
        expect(springSvg.querySelector('clipPath')).not.toBeNull();

        const reverse = renderDiagram({ algorithm: 'reverse' });
        const reverseSvg = within(reverse.container).getByRole('img', {
            name: 'Example hits going in and the same hits played backwards',
        });
        const reverseLabels = labelsOf(reverse.container);
        expect(reverseLabels).toContain('In');
        expect(reverseLabels).toContain('Out');
        expect(reverseSvg.querySelector('clipPath')).not.toBeNull();
    });

    it('scopes gradient and clipPath IDs uniquely across multiple mounted diagrams', () => {
        const { container } = render(
            <>
                <SignalFlowDiagram params={{ ...DEFAULT_PARAMS, algorithm: 'plate' }} />
                <SignalFlowDiagram params={{ ...DEFAULT_PARAMS, algorithm: 'spring' }} />
            </>
        );
        const svgs = Array.from(container.querySelectorAll('svg'));
        const plateGradId = svgs[0]?.querySelector('linearGradient')?.id ?? '';
        const springGradId = svgs[1]?.querySelector('linearGradient')?.id ?? '';
        const springClipId = svgs[1]?.querySelector('clipPath')?.id ?? '';

        expect(plateGradId).not.toBe('');
        expect(springGradId).not.toBe('');
        expect(plateGradId).not.toBe(springGradId);
        expect(svgs[1]?.querySelector('g')).toHaveAttribute('clip-path', `url(#${springClipId})`);
    });
});
