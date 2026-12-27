import { render, within } from '@testing-library/react';
import { assert, describe, it, expect } from 'vitest';

import { type ProofChamberAlgorithm } from '../../../models/ProofChamberState';
import { SignalFlowDiagram } from '../SignalFlowDiagram';

function labelsFor(algorithm: ProofChamberAlgorithm, shimmer = false, freeze = false): string[] {
    const { container } = render(
        <SignalFlowDiagram algorithm={algorithm} shimmerEnabled={shimmer} freezeEnabled={freeze} />
    );
    return Array.from(container.querySelectorAll('svg text'), (node) => node.textContent ?? '');
}

describe('SignalFlowDiagram', () => {
    it('describes the selected signal paths and resolves arrows within each mounted diagram', () => {
        const { container } = render(
            <>
                <SignalFlowDiagram algorithm="plate" shimmerEnabled={false} freezeEnabled={false} />
                <SignalFlowDiagram algorithm="reverse" shimmerEnabled={false} freezeEnabled={false} />
            </>
        );
        const [plate, reverse] = within(container).getAllByRole('img', { name: 'Signal flow diagram' });
        expect(plate).toHaveAccessibleDescription(/4× Diffuser to Tank L.*14 Taps to Stereo Out/);
        expect(reverse).toHaveAccessibleDescription(/Reverse Buf to Grain Flip \(backwards\).*Hann Fade to Stereo Out/);

        const plateDescriptionId = plate?.querySelector('desc')?.id;
        const reverseDescriptionId = reverse?.querySelector('desc')?.id;
        expect(plateDescriptionId).toBeTruthy();
        expect(reverseDescriptionId).toBeTruthy();
        expect(plateDescriptionId).not.toBe(reverseDescriptionId);
        expect(plate).toHaveAttribute('aria-describedby', plateDescriptionId);
        expect(reverse).toHaveAttribute('aria-describedby', reverseDescriptionId);

        const plateMarkerId = plate?.querySelector('marker')?.id;
        const reverseMarkerId = reverse?.querySelector('marker')?.id;
        assert.isDefined(plateMarkerId);
        assert.isDefined(reverseMarkerId);
        expect(plateMarkerId).not.toBe('');
        expect(reverseMarkerId).not.toBe('');
        expect(plateMarkerId).not.toBe(reverseMarkerId);
        expect(plate?.querySelector('line')).toHaveAttribute('marker-end', `url(#${plateMarkerId})`);
        expect(reverse?.querySelector('line')).toHaveAttribute('marker-end', `url(#${reverseMarkerId})`);
    });

    it('describes the FDN input split and the directed feedback path', () => {
        const { container } = render(
            <SignalFlowDiagram algorithm="fdn-8" shimmerEnabled={false} freezeEnabled={false} />
        );
        const diagram = within(container).getByRole('img', { name: 'Signal flow diagram' });

        expect(diagram).toHaveAccessibleDescription(/Input to Early Ref/);
        expect(diagram).toHaveAccessibleDescription(/Input to FDN-8/);
        expect(diagram).toHaveAccessibleDescription(/FDN-8 to Hadamard/);
        expect(diagram).toHaveAccessibleDescription(/Hadamard to FDN-8 \(feedback\)/);
        expect(diagram).toHaveAccessibleDescription(/Hadamard to Absorptive/);
        expect(diagram).toHaveAccessibleDescription(/Absorptive to FDN-8/);
        expect(diagram).toHaveAccessibleDescription(/Early Ref to E\/L Mix/);
        expect(diagram).toHaveAccessibleDescription(/Hadamard to E\/L Mix/);
        expect(diagram).toHaveAccessibleDescription(/E\/L Mix to Stereo Out/);
    });

    it('draws the reverse buffer stages rather than falling through to an empty diagram', () => {
        const labels = labelsFor('reverse');
        expect(labels).toContain('Reverse Buf');
        expect(labels).toContain('Grain Flip');
        expect(labels).toContain('Hann Fade');
        expect(labels).toContain('Stereo Out');
    });

    it('gives reverse a different topology from the plate it would otherwise duplicate', () => {
        const plate = labelsFor('plate');
        const reverse = labelsFor('reverse');
        expect(reverse).not.toEqual(plate);
        expect(reverse).not.toContain('4× Diffuser');
        expect(plate).not.toContain('Reverse Buf');
    });
});

describe('SignalFlowDiagram — shimmer and freeze conditionals', () => {
    it('does not include Shimmer node when shimmerEnabled is false', () => {
        const labels = labelsFor('plate', false, false);
        expect(labels).not.toContain('Shimmer');
    });

    it('includes Shimmer node when shimmerEnabled is true', () => {
        const labels = labelsFor('plate', true, false);
        expect(labels).toContain('Shimmer');
    });

    it('includes Input node regardless of freeze state', () => {
        const labels = labelsFor('plate', false, true);
        expect(labels).toContain('Input');
    });
});

describe('SignalFlowDiagram — FDN algorithm distinction', () => {
    it('shows FDN-8 label for fdn-8 algorithm', () => {
        const labels = labelsFor('fdn-8');
        expect(labels).toContain('FDN-8');
    });

    it('shows FDN-16 label for fdn-16 algorithm', () => {
        const labels = labelsFor('fdn-16');
        expect(labels).toContain('FDN-16');
    });

    it('does not show FDN-8 label when fdn-16 is selected', () => {
        const labels = labelsFor('fdn-16');
        expect(labels).not.toContain('FDN-8');
    });
});

describe('SignalFlowDiagram — light-theme legibility and layout', () => {
    it('scales across the available width instead of staying compressed at 65px height', () => {
        const { container } = render(
            <SignalFlowDiagram algorithm="fdn-16" shimmerEnabled={false} freezeEnabled={false} />
        );
        const svg = within(container).getByRole('img', { name: 'Signal flow diagram' });
        const className = svg.getAttribute('class') ?? '';
        expect(className).not.toContain('h-[65px]');
        expect(className).toContain('w-full');
        expect(className).toContain('h-auto');

        const nodeLabels = Array.from(svg.querySelectorAll('text')).filter((node) => {
            const text = node.textContent ?? '';
            return ['Input', 'Early Ref', 'FDN-16', 'Hadamard', 'Absorptive', 'E/L Mix', 'Stereo Out'].includes(text);
        });
        expect(nodeLabels).toHaveLength(7);
        for (const label of nodeLabels) {
            expect(Number(label.getAttribute('font-size'))).toBeGreaterThanOrEqual(10);
        }
    });

    it('uses semantic theme tokens instead of faint hardcoded colors', () => {
        const { container } = render(
            <SignalFlowDiagram algorithm="plate" shimmerEnabled={true} freezeEnabled={true} />
        );
        const frame = container.firstElementChild;
        expect(frame?.getAttribute('class') ?? '').not.toContain('bg-black/[0.16]');

        const markup = container.querySelector('svg')?.outerHTML ?? '';
        expect(markup).not.toContain('rgba(255,255,255,0.25)');
        expect(markup).not.toContain('rgba(127,184,196,0.3)');
        expect(markup).not.toContain('#7fb8c4');
        expect(markup).toContain('var(--color-accent-cyan)');
        expect(markup).toContain('var(--color-surface-raised)');
    });

    it('renders fdn-16 key labels and resolves marker-end on every arrow', () => {
        const { container } = render(
            <SignalFlowDiagram algorithm="fdn-16" shimmerEnabled={false} freezeEnabled={false} />
        );
        const svg = within(container).getByRole('img', { name: 'Signal flow diagram' });
        const labels = Array.from(svg.querySelectorAll('text'), (node) => node.textContent ?? '');
        for (const expected of ['FDN-16', 'Hadamard', 'Absorptive', 'E/L Mix', 'Stereo Out']) {
            expect(labels).toContain(expected);
        }

        const markerIds = new Set(Array.from(svg.querySelectorAll('marker'), (marker) => marker.id));
        const arrows = [...svg.querySelectorAll('[marker-end]')];
        expect(arrows.length).toBeGreaterThan(0);
        for (const arrow of arrows) {
            const ref = arrow.getAttribute('marker-end') ?? '';
            const match = /^url\(#(.+)\)$/.exec(ref);
            expect(match).not.toBeNull();
            expect(markerIds.has(match?.[1] ?? '')).toBe(true);
        }
    });
});
