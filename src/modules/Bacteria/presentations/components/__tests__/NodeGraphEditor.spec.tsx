import { type ComponentProps } from 'react';

import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { DEFAULT_PATCH } from '../../../models/BacteriaPatch';
import { NodeGraphEditor } from '../NodeGraphEditor';

import type { BacteriaBand } from '../../../models/BacteriaPatch';

type Props = ComponentProps<typeof NodeGraphEditor>;

function band(overrides: Partial<BacteriaBand> = {}): BacteriaBand {
    return { ...DEFAULT_PATCH.bands[0]!, ...overrides };
}

function props(
    count: number,
    mode: Props['globalRouting'],
    bands = Array.from({ length: count }, () => band())
): Props {
    return { width: 640, height: 400, bandCount: count, bands, globalRouting: mode, crossoverFreqs: [500, 2000] };
}

function group(container: HTMLElement, label: string): SVGGElement {
    const matches = [...container.querySelectorAll('g')].filter((g) =>
        [...g.querySelectorAll('text')].some((text) => text.textContent === label)
    );
    expect(matches).toHaveLength(1);
    return matches[0]!;
}

function edges(container: HTMLElement): string[] {
    const nodes = [...container.querySelectorAll('g')].flatMap((g) => {
        const rect = g.querySelector('rect');
        const label = g.querySelector('text');
        if (!rect || !label) {
            return [];
        }
        return [
            {
                label: label.textContent!,
                x: Number(rect.getAttribute('x')),
                y: Number(rect.getAttribute('y')),
                width: Number(rect.getAttribute('width')),
                height: Number(rect.getAttribute('height')),
            },
        ];
    });
    const match = (x: number, y: number): string => {
        const matches = nodes.filter(
            (node) =>
                x >= node.x - 0.01 &&
                x <= node.x + node.width + 0.01 &&
                y >= node.y - 0.01 &&
                y <= node.y + node.height + 0.01
        );
        expect(matches).toHaveLength(1);
        return matches[0]!.label;
    };
    return [...container.querySelectorAll('path')]
        .map((path) => {
            const numbers = (path.getAttribute('d')?.match(/-?(?:\d+\.?\d*|\.\d+)/g) ?? []).map(Number);
            expect(numbers.length).toBeGreaterThanOrEqual(4);
            return `${match(numbers[0]!, numbers[1]!)} → ${match(numbers.at(-2)!, numbers.at(-1)!)}`;
        })
        .sort();
}

function serialEdges(count: number): string[] {
    const nodes = ['Input', ...Array.from({ length: count }, (_, i) => `Band ${i + 1}`), 'Output'];
    return nodes
        .slice(1)
        .map((node, i) => `${nodes[i]} → ${node}`)
        .sort();
}

describe('NodeGraphEditor', () => {
    it('retains the requested SVG size and routing label', () => {
        const { container } = render(<NodeGraphEditor {...props(1, 'mid-side')} />);
        expect(container.querySelector('svg')).toHaveAttribute('width', '640');
        expect(container.querySelector('svg')).toHaveAttribute('height', '400');
        expect(container.querySelector('svg')).toHaveClass('bg-surface-inset');
        expect(container.querySelector('svg > rect[fill="url(#grid)"]')).not.toBeNull();
        expect(container).toHaveTextContent('mid-side');
    });

    it.each([1, 2, 6])('connects %i serial bands in order', (count) => {
        const { container } = render(<NodeGraphEditor {...props(count, 'serial')} />);
        expect(edges(container)).toEqual(serialEdges(count));
        expect(container).not.toHaveTextContent('Crossover');
        expect(container).not.toHaveTextContent('Sum');
    });

    it.each([1, 2, 6])('shows the parallel topology for %i bands', (count) => {
        const { container } = render(<NodeGraphEditor {...props(count, 'parallel')} />);
        const expected =
            count === 1
                ? serialEdges(1)
                : [
                      'Input → Crossover',
                      ...Array.from({ length: count }, (_, i) => `Crossover → Band ${i + 1}`),
                      ...Array.from({ length: count }, (_, i) => `Band ${i + 1} → Sum`),
                      'Sum → Output',
                  ].sort();
        expect(edges(container)).toEqual(expected);
    });

    it.each([1, 2, 6])('shows the mid/side topology and unused lanes for %i bands', (count) => {
        const { container } = render(<NodeGraphEditor {...props(count, 'mid-side')} />);
        const side = count === 1 ? 'Direct Side' : 'Band 2';
        expect(edges(container)).toEqual(
            [
                'Input → Encode M/S',
                'Encode M/S → Band 1',
                `Encode M/S → ${side}`,
                'Band 1 → Decode M/S',
                `${side} → Decode M/S`,
                'Decode M/S → Output',
            ].sort()
        );
        expect(group(container, 'Band 1')).toHaveTextContent('Mid');
        if (count > 1) {
            expect(group(container, 'Band 2')).toHaveTextContent('Side');
        }
        for (let i = 3; i <= count; i++) {
            expect(group(container, `Band ${i}`)).toHaveTextContent('Unused');
        }
    });

    it.each([{ mute: true }, { enabled: false }])(
        'shows serial excluded bands as bypassed without breaking the chain: %o',
        (state) => {
            const { container } = render(<NodeGraphEditor {...props(2, 'serial', [band(state), band()])} />);
            expect(group(container, 'Band 1')).toHaveTextContent('Bypass');
            expect(edges(container)).toEqual(serialEdges(2));
        }
    );

    it('bypasses the non-solo serial band while preserving the chain', () => {
        const { container } = render(<NodeGraphEditor {...props(2, 'serial', [band({ solo: true }), band()])} />);
        expect(group(container, 'Band 1')).not.toHaveTextContent('Bypass');
        expect(group(container, 'Band 2')).toHaveTextContent('Bypass');
        expect(edges(container)).toEqual(serialEdges(2));
    });

    it.each([{ mute: true }, { enabled: false }])(
        'shows a parallel excluded branch as silent without removing its configured edges: %o',
        (state) => {
            const { container } = render(<NodeGraphEditor {...props(2, 'parallel', [band(state), band()])} />);
            expect(group(container, 'Band 1')).toHaveTextContent('Silent');
            expect(edges(container)).toEqual(
                [
                    'Input → Crossover',
                    'Crossover → Band 1',
                    'Crossover → Band 2',
                    'Band 1 → Sum',
                    'Band 2 → Sum',
                    'Sum → Output',
                ].sort()
            );
        }
    );

    it.each(['serial', 'parallel'] as const)(
        'counts a disabled solo band when excluding active-prefix bands in %s',
        (mode) => {
            const { container } = render(
                <NodeGraphEditor {...props(2, mode, [band({ enabled: false, solo: true }), band()])} />
            );
            const status = mode === 'serial' ? 'Bypass' : 'Silent';
            expect(group(container, 'Band 1')).toHaveTextContent(status);
            expect(group(container, 'Band 2')).toHaveTextContent(status);
            if (mode === 'serial') {
                expect(edges(container)).toEqual(serialEdges(2));
            } else {
                expect(edges(container)).toEqual(
                    [
                        'Input → Crossover',
                        'Crossover → Band 1',
                        'Crossover → Band 2',
                        'Band 1 → Sum',
                        'Band 2 → Sum',
                        'Sum → Output',
                    ].sort()
                );
                expect(container.querySelectorAll('path[stroke-dasharray="4 3"]')).toHaveLength(4);
            }
        }
    );

    it.each(['serial', 'parallel'] as const)('ignores a solo flag beyond the active band count in %s', (mode) => {
        const { container } = render(<NodeGraphEditor {...props(2, mode, [band(), band(), band({ solo: true })])} />);
        const status = mode === 'serial' ? 'Bypass' : 'Silent';
        expect(group(container, 'Band 1')).not.toHaveTextContent(status);
        expect(group(container, 'Band 2')).not.toHaveTextContent(status);
        expect(container).not.toHaveTextContent('Band 3');
    });

    it('marks a parallel branch silent when another band is soloed', () => {
        const { container } = render(<NodeGraphEditor {...props(2, 'parallel', [band({ solo: true }), band()])} />);
        expect(group(container, 'Band 2')).toHaveTextContent('Silent');
    });

    it.each([{ mute: true }, { enabled: false }])(
        'shows a muted or disabled M/S lane as silent while unused lanes stay unused: %o',
        (state) => {
            const { container } = render(<NodeGraphEditor {...props(3, 'mid-side', [band(state), band(), band()])} />);
            expect(group(container, 'Band 1')).toHaveTextContent('Silent');
            expect(group(container, 'Band 3')).toHaveTextContent('Unused');
        }
    );

    it('explains that solo is ignored in M/S', () => {
        const { container } = render(
            <NodeGraphEditor
                {...props(6, 'mid-side', [band({ solo: true }), band(), band(), band(), band(), band({ solo: true })])}
            />
        );
        expect(container).toHaveTextContent(/solo.*ignored/i);
        expect(group(container, 'Band 1')).not.toHaveTextContent('Silent');
        expect(group(container, 'Band 2')).not.toHaveTextContent('Silent');
        expect(group(container, 'Band 6')).toHaveTextContent('Unused');
    });

    it('shows only enabled effects and does not turn modulation into a stage', () => {
        const mixed = band({
            distortionEnabled: true,
            phaserEnabled: true,
            filterEnabled: false,
            chorusEnabled: false,
            granularEnabled: false,
            spectralEnabled: false,
            freqShiftEnabled: false,
            lofiEnabled: false,
            convolutionEnabled: false,
            modulationEnabled: true,
        });
        const { container } = render(
            <NodeGraphEditor
                {...props(2, 'parallel', [
                    mixed,
                    band({
                        distortionEnabled: false,
                        filterEnabled: false,
                        chorusEnabled: false,
                        phaserEnabled: false,
                        granularEnabled: false,
                        spectralEnabled: false,
                        freqShiftEnabled: false,
                        lofiEnabled: false,
                        convolutionEnabled: false,
                        modulationEnabled: true,
                    }),
                ])}
            />
        );
        const first = group(container, 'Band 1');
        expect(first).toHaveTextContent('Dist');
        expect(first).toHaveTextContent('Phaser');
        for (const label of ['Filter', 'Chorus', 'Grain', 'Spectral', 'FShift', 'Lo-Fi', 'Body', 'Modulation']) {
            expect(first).not.toHaveTextContent(label);
            expect(group(container, 'Band 2')).not.toHaveTextContent(label);
        }
        expect(group(container, 'Band 2')).not.toHaveTextContent('Dist');
        expect(group(container, 'Band 2')).not.toHaveTextContent('Phaser');
    });

    it('retains M/S identities when a used lane is silent and omits its effects', () => {
        const { container } = render(
            <NodeGraphEditor {...props(2, 'mid-side', [band({ mute: true, phaserEnabled: true }), band()])} />
        );
        expect(group(container, 'Band 1')).toHaveTextContent('Mid');
        expect(group(container, 'Band 1')).toHaveTextContent('Silent');
        expect(group(container, 'Band 1')).not.toHaveTextContent('Phaser');
        expect(group(container, 'Band 2')).toHaveTextContent('Side');
        expect(container.querySelectorAll('path[stroke-dasharray="4 3"]')).toHaveLength(2);
    });

    it('provides a keyboard-focusable region when the serial graph exceeds its width', () => {
        const { getByRole } = render(<NodeGraphEditor {...props(6, 'serial')} width={200} />);
        expect(getByRole('region', { name: 'Scrollable routing diagram' })).toHaveAttribute('tabindex', '0');
    });

    it('keeps all six M/S bands inside a compact scrollable graph without overlapping', () => {
        const { container, getByRole } = render(<NodeGraphEditor {...props(6, 'mid-side')} width={200} />);
        expect(getByRole('region', { name: 'Scrollable routing diagram' })).toHaveAttribute('tabindex', '0');
        const svg = container.querySelector('svg')!;
        const width = Number(svg.getAttribute('width'));
        const rects = Array.from({ length: 6 }, (_, i) => group(container, `Band ${i + 1}`).querySelector('rect')!);
        for (const rect of rects) {
            expect(Number(rect.getAttribute('x'))).toBeGreaterThanOrEqual(0);
            expect(Number(rect.getAttribute('x')) + Number(rect.getAttribute('width'))).toBeLessThanOrEqual(width);
        }
        for (let i = 0; i < rects.length; i++) {
            for (let j = i + 1; j < rects.length; j++) {
                const a = rects[i]!;
                const b = rects[j]!;
                const separated =
                    Number(a.getAttribute('x')) + Number(a.getAttribute('width')) <= Number(b.getAttribute('x')) ||
                    Number(b.getAttribute('x')) + Number(b.getAttribute('width')) <= Number(a.getAttribute('x')) ||
                    Number(a.getAttribute('y')) + Number(a.getAttribute('height')) <= Number(b.getAttribute('y')) ||
                    Number(b.getAttribute('y')) + Number(b.getAttribute('height')) <= Number(a.getAttribute('y'));
                expect(separated).toBe(true);
            }
        }
    });

    it('shows all enabled effects in DSP order within the band rectangle', () => {
        const all = band({
            distortionEnabled: true,
            filterEnabled: true,
            chorusEnabled: true,
            phaserEnabled: true,
            granularEnabled: true,
            spectralEnabled: true,
            freqShiftEnabled: true,
            lofiEnabled: true,
            convolutionEnabled: true,
            modulationEnabled: true,
        });
        const { container } = render(<NodeGraphEditor {...props(1, 'serial', [all])} />);
        const node = group(container, 'Band 1');
        const labels = [...node.querySelectorAll('text')];
        expect(labels.map((text) => text.textContent)).toEqual(
            expect.arrayContaining([
                'Band 1',
                'Dist',
                'Filter',
                'Chorus',
                'Phaser',
                'Grain',
                'Spectral',
                'FShift',
                'Lo-Fi',
                'Body',
            ])
        );
        expect(
            labels
                .map((text) => text.textContent)
                .filter((label) =>
                    ['Dist', 'Filter', 'Chorus', 'Phaser', 'Grain', 'Spectral', 'FShift', 'Lo-Fi', 'Body'].includes(
                        label ?? ''
                    )
                )
        ).toEqual(['Dist', 'Filter', 'Chorus', 'Phaser', 'Grain', 'Spectral', 'FShift', 'Lo-Fi', 'Body']);
        expect(node).not.toHaveTextContent('Modulation');
        const rect = node.querySelector('rect')!;
        const top = Number(rect.getAttribute('y'));
        const bottom = top + Number(rect.getAttribute('height'));
        for (const label of labels) {
            const y = Number(label.getAttribute('y'));
            expect(y).toBeGreaterThanOrEqual(top);
            expect(y).toBeLessThanOrEqual(bottom);
        }
    });

    it('uses valid fill and opacity and restores hover stroke and fill on leave', () => {
        const { container } = render(<NodeGraphEditor {...props(1, 'serial')} />);
        const input = group(container, 'Input');
        const rect = input.querySelector('rect')!;
        expect(rect).toHaveAttribute('fill', 'rgb(255,255,255)');
        expect(rect).toHaveAttribute('fill-opacity', '0.1');
        expect(rect).toHaveAttribute('stroke-width', '1');
        fireEvent.mouseEnter(input);
        expect(rect).toHaveAttribute('fill-opacity', '0.2');
        expect(rect).toHaveAttribute('stroke-width', '1.5');
        fireEvent.mouseLeave(input);
        expect(rect).toHaveAttribute('fill-opacity', '0.1');
        expect(rect).toHaveAttribute('stroke-width', '1');
    });
});
