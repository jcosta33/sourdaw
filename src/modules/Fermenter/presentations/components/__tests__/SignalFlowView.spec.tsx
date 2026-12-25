import { type ComponentProps } from 'react';

import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { DEFAULT_PATCH } from '../../../models/FermenterPatch';
import { SignalFlowView } from '../SignalFlowView';

import type { FermenterPatch } from '../../../models/FermenterPatch';

function patch(overrides: Partial<FermenterPatch> = {}): FermenterPatch {
    return { ...DEFAULT_PATCH, ...overrides };
}

type Props = ComponentProps<typeof SignalFlowView>;

function renderFlow(overrides: Partial<FermenterPatch> = {}, onOpen: Props['onOpen'] = vi.fn()) {
    return render(<SignalFlowView patch={patch(overrides)} onOpen={onOpen} />);
}

const stage = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name},`, 'u') });

const stageNames = (list: string): (string | null)[] =>
    within(screen.getByRole('list', { name: list }))
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label'));

const layerLines = (): HTMLElement[] =>
    Array.from(screen.getByRole('list', { name: 'Layers' }).querySelectorAll<HTMLElement>(':scope > li'));

/** The stage, once it has been seen to print `state`; the case asserts what it says to a screen reader. */
function stagePrinting(name: string, state: string): HTMLElement {
    const button = stage(name);
    expect(within(button).getByText(state)).toBeInTheDocument();
    return button;
}

describe('SignalFlowView', () => {
    describe('what each stage says', () => {
        it('gives the chosen layer its engine and every other layer its name only', () => {
            renderFlow({ oscEngine: 2, numLayers: 2, activeLayer: 1 });

            const [first, second] = layerLines();
            expect(first).toHaveTextContent(/^Layer 1$/u);
            expect(second).toHaveAttribute('aria-current', 'true');
            expect(within(second!).getByRole('button', { name: 'Oscillator, FM, open' })).toBeInTheDocument();
        });

        it('names the engine that plays when oscEngine is out of range', () => {
            renderFlow({ oscEngine: 99 });
            expect(stagePrinting('Oscillator', 'Sampler')).toHaveAccessibleName('Oscillator, Sampler, open');
        });

        it('shows the Warp stage as "Off" when warpMode/amount are inactive', () => {
            renderFlow({ warpMode: 0, warpAmount: 0 });
            expect(stagePrinting('Warp', 'Off')).toHaveAccessibleName('Warp, Off, open');
        });

        it('shows the Warp stage with its mode name when active', () => {
            renderFlow({ warpMode: 2, warpAmount: 0.5 });
            expect(stagePrinting('Warp', 'Quantize')).toHaveAccessibleName('Warp, Quantize, open');
        });

        it.each([
            [0, 'SVF'],
            [1, 'Moog'],
        ])('shows the Filter stage with the name of model %i', (filterModel, name) => {
            renderFlow({ filterModel });
            expect(stagePrinting('Filter', name)).toHaveAccessibleName(`Filter, ${name}, open`);
        });

        it.each([
            [0, 'Off'],
            [0.5, 'On'],
        ])('shows Voice at drive %f as %s', (voiceDrive, state) => {
            renderFlow({ voiceDrive });
            expect(stagePrinting('Voice', state)).toHaveAccessibleName(`Voice, ${state}, open`);
        });

        it.each([
            [0, 'Off'],
            [0.25, '25%'],
        ])('shows Distortion at mix %f as %s', (distMix, state) => {
            renderFlow({ distMix });
            expect(stagePrinting('Distortion', state)).toHaveAccessibleName(`Distortion, ${state}, open`);
        });

        it.each([
            [0, 'Off'],
            [0.5, '50%'],
        ])('shows Compressor at mix %f as %s', (compMix, state) => {
            renderFlow({ compMix, compRatio: 7 });
            expect(stagePrinting('Compressor', state)).toHaveAccessibleName(`Compressor, ${state}, open`);
        });

        it.each([0, 1])('names the reverb stage Reverb for algorithm %i', (reverbType) => {
            renderFlow({ reverbType, reverbMix: 0.3 });
            expect(stagePrinting('Reverb', '30%')).toHaveAccessibleName('Reverb, 30%, open');
        });

        it.each([
            [0, 'Off'],
            [0.2, '20%'],
        ])('shows Reverb at mix %f as %s', (reverbMix, state) => {
            renderFlow({ reverbMix });
            expect(stagePrinting('Reverb', state)).toHaveAccessibleName(`Reverb, ${state}, open`);
        });

        it.each([
            [0, 'Off'],
            [3, 'On'],
        ])('shows EQ with a high gain of %i dB as %s', (eqHighGain, state) => {
            renderFlow({ eqLowGain: 0, eqMidGain: 0, eqHighGain });
            expect(stagePrinting('EQ', state)).toHaveAccessibleName(`EQ, ${state}, open`);
        });

        it.each([
            [0, 'Off'],
            [0.5, '50%'],
        ])('shows Delay at mix %f as %s', (delayMix, state) => {
            renderFlow({ delayMix, delayTime: 420 });
            expect(stagePrinting('Delay', state)).toHaveAccessibleName(`Delay, ${state}, open`);
        });

        it('shows Chorus and Phaser mix percentages when active, else Off', () => {
            const { rerender } = renderFlow({ chorusMix: 0, phaserMix: 0 });
            expect(stagePrinting('Chorus', 'Off')).toHaveAccessibleName('Chorus, Off, open');
            expect(stagePrinting('Phaser', 'Off')).toHaveAccessibleName('Phaser, Off, open');

            rerender(<SignalFlowView patch={patch({ chorusMix: 0.4, phaserMix: 0.6 })} onOpen={vi.fn()} />);
            expect(stagePrinting('Chorus', '40%')).toHaveAccessibleName('Chorus, 40%, open');
            expect(stagePrinting('Phaser', '60%')).toHaveAccessibleName('Phaser, 60%, open');
        });

        it('shows Output as the master gain percentage', () => {
            renderFlow({ stereoWidth: 1.5, masterGain: 0.8 });
            expect(stagePrinting('Output', '80%')).toHaveAccessibleName('Output, 80%, open');
        });

        it.each([
            ['a mix at the engine threshold', { distMix: 0.001 }, 'Distortion', 'Off'],
            ['an EQ band at the engine threshold', { eqLowGain: -0.1, eqMidGain: 0, eqHighGain: 0 }, 'EQ', 'Off'],
            ['a voice drive at the engine threshold', { voiceDrive: 0.001 }, 'Voice', 'Off'],
            ['a warp amount at the engine threshold', { warpMode: 1, warpAmount: 0.001 }, 'Warp', 'Off'],
        ])('leaves %s off, as the engine does', (_case, overrides, name, state) => {
            renderFlow(overrides);
            expect(stagePrinting(name, state)).toHaveAccessibleName(`${name}, ${state}, open`);
        });
    });

    describe('what plays, in order', () => {
        it('runs the chosen layer through oscillator, warp, filter and voice', () => {
            renderFlow();
            expect(stageNames('Layer 1 stages').map((name) => name?.split(',')[0])).toEqual([
                'Oscillator',
                'Warp',
                'Filter',
                'Voice',
            ]);
        });

        it('runs the shared effects in the engine order, after the layers', () => {
            renderFlow();
            expect(stageNames('Shared effects').map((name) => name?.split(',')[0])).toEqual([
                'Distortion',
                'Compressor',
                'Reverb',
                'Delay',
                'Chorus',
                'Phaser',
                'EQ',
                'Output',
            ]);
            const layers = screen.getByRole('list', { name: 'Layers' });
            const effects = screen.getByRole('list', { name: 'Shared effects' });
            expect(layers.compareDocumentPosition(effects)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
        });

        it.each([
            [0, 1],
            [2.7, 2],
            [4, 4],
            [9, 4],
        ])('draws one line for each layer the engine plays at a stored count of %f', (numLayers, lines) => {
            renderFlow({ numLayers });
            expect(layerLines()).toHaveLength(lines);
        });

        it('gives a chosen layer that does not play its own line, with the stages, after the others', () => {
            renderFlow({ numLayers: 2, activeLayer: 2 });

            const [first, second, unused, ...rest] = layerLines();
            expect(rest).toEqual([]);
            expect(first).toHaveTextContent(/^Layer 1$/u);
            expect(second).toHaveTextContent(/^Layer 2$/u);
            expect(within(unused!).getByText('Layer 3, not in use')).toBeInTheDocument();
            expect(stageNames('Layer 3 stages').map((name) => name?.split(',')[0])).toEqual([
                'Oscillator',
                'Warp',
                'Filter',
                'Voice',
            ]);
            for (const line of layerLines()) {
                expect(line).not.toHaveAttribute('aria-current');
            }
        });

        it.each([
            [1.7, 'Layer 2'],
            [-0.5, 'Layer 1'],
        ])('gives the stages to the layer the engine edits at a stored activeLayer of %f', (activeLayer, name) => {
            renderFlow({ numLayers: 2, activeLayer });

            const current = layerLines().filter((line) => line.getAttribute('aria-current') === 'true');
            expect(current).toHaveLength(1);
            expect(within(current[0]!).getByRole('list', { name: `${name} stages` })).toBeInTheDocument();
            expect(layerLines()).toHaveLength(2);
        });

        it.each([
            ['one layer, chosen', { numLayers: 1, activeLayer: 0 }, 0],
            ['two layers', { numLayers: 2, activeLayer: 0 }, 1],
            ['a chosen layer that does not play', { numLayers: 1, activeLayer: 1 }, 1],
        ])('counts the lines saying the settings may differ from the layers: %s', (_case, overrides, lines) => {
            renderFlow(overrides);
            expect(screen.queryAllByText('Patch settings may differ from individual layers')).toHaveLength(lines);
        });
    });

    describe('what a stage opens', () => {
        function opened(name: string): unknown[][] {
            const onOpen = vi.fn();
            renderFlow({}, onOpen);
            fireEvent.click(stage(name));
            return onOpen.mock.calls;
        }

        it('maps the oscillator stage to the "osc" section', () => {
            expect(opened('Oscillator')).toEqual([[{ section: 'osc' }]]);
        });

        it('maps the Warp stage to the "osc" section (shares the oscillator section)', () => {
            expect(opened('Warp')).toEqual([[{ section: 'osc' }]]);
        });

        it('maps the Filter stage to the "filter" section', () => {
            expect(opened('Filter')).toEqual([[{ section: 'filter' }]]);
        });

        it.each([
            ['Voice', 'voice'],
            ['Distortion', 'distortion'],
            ['Compressor', 'compressor'],
            ['Reverb', 'reverb'],
            ['EQ', 'eq'],
        ])('maps the %s stage to the "fx" section with that effect', (name, effect) => {
            expect(opened(name)).toEqual([[{ section: 'fx', effect }]]);
        });

        it('opens nothing from a layer’s name or a line', () => {
            const onOpen = vi.fn();
            const { container } = renderFlow({ numLayers: 2 }, onOpen);
            fireEvent.click(screen.getByText('Layer 2'));
            fireEvent.click(container.querySelector('[data-flow-line]')!);
            expect(onOpen).not.toHaveBeenCalled();
        });

        it.each([
            ['Delay', 'delay'],
            ['Chorus', 'chorus'],
            ['Phaser', 'phaser'],
            ['Output', 'output'],
        ])('maps the %s stage on a later row to "fx" with that effect', (name, effect) => {
            expect(opened(name)).toEqual([[{ section: 'fx', effect }]]);
        });
    });

    describe('how the stages are drawn', () => {
        it('tells a stage that is off from one that is on by its token colour, with no fade', () => {
            renderFlow({ distMix: 0, delayMix: 0.5 });

            expect(stage('Distortion')).toHaveClass('text-text-tertiary');
            expect(stage('Delay')).toHaveClass('text-text-primary');
            for (const button of screen.getAllByRole('button')) {
                expect(Array.from(button.classList).filter((name) => name.startsWith('opacity-'))).toEqual([]);
            }
        });

        it('leads into every stage with one hidden line that forced colours keep', () => {
            const { container } = renderFlow();
            const lines = container.querySelectorAll('[data-flow-line]');

            expect(lines).toHaveLength(screen.getAllByRole('button').length);
            for (const line of lines) {
                expect(line).toHaveAttribute('aria-hidden', 'true');
                expect(line).toHaveClass('h-px', 'bg-control-rail-edge', 'forced-colors:bg-[CanvasText]');
                expect(line.nextElementSibling?.tagName).toBe('BUTTON');
            }
        });

        it('gives every stage an edge of its own under forced colours', () => {
            renderFlow();

            for (const button of screen.getAllByRole('button')) {
                expect(button).toHaveClass('forced-colors:border', 'forced-colors:border-[ButtonBorder]');
            }
        });

        it('keeps every layer’s line when four layers play', () => {
            renderFlow({ numLayers: 4, activeLayer: 3 });

            expect(layerLines()).toHaveLength(4);
            expect(within(layerLines()[3]!).getByText('Layer 4')).toBeInTheDocument();
            expect(within(layerLines()[3]!).getAllByRole('button')).toHaveLength(4);
        });

        it('takes its colours from the theme’s classes, with nothing painted by script', () => {
            const { container } = renderFlow();

            expect(container.querySelector('canvas')).toBeNull();
            expect(container.querySelector('[style]')).toBeNull();
        });

        it('is a named group of ordered lists with nothing to scroll', () => {
            const { container } = renderFlow();
            const group = screen.getByRole('group', { name: 'Signal flow' });

            expect(within(group).getByRole('list', { name: 'Layers' }).tagName).toBe('OL');
            expect(within(group).getByRole('list', { name: 'Shared effects' }).tagName).toBe('OL');
            expect(screen.queryByRole('button', { name: /^Scroll signal flow/u })).not.toBeInTheDocument();
            expect(container.querySelector('.overflow-x-auto')).toBeNull();
            expect(screen.queryByText('Active')).not.toBeInTheDocument();
        });
    });
});
