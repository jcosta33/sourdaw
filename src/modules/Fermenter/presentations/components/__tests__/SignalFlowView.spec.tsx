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
            expect(stagePrinting('Warp', 'Off')).toHaveAccessibleName('Warp, Off, 0%, open');
        });

        it('shows the Warp stage with its mode name when active', () => {
            renderFlow({ warpMode: 2, warpAmount: 0.5 });
            expect(stagePrinting('Warp', 'Quantize')).toHaveAccessibleName('Warp, Quantize, 50%, open');
        });

        it.each([
            [0, 0, 'SVF Low pass'],
            [0, 3, 'SVF Notch'],
            [1, 3, 'Moog'],
            [5, 1, 'SEM Low notch'],
        ])('shows the Filter stage of model %i, type %i, as %s', (filterModel, filterMode, name) => {
            renderFlow({ filterModel, filterMode });
            expect(stagePrinting('Filter', name)).toHaveAccessibleName(`Filter, ${name}, 5.0 kHz, resonance 1.0, open`);
        });

        it('says a filter that rings by itself is self-oscillating, in place of its resonance', () => {
            renderFlow({ filterModel: 1, filterCutoff: 1000, filterResonance: 10 });

            expect(stage('Filter')).toHaveAccessibleName('Filter, Moog, 1.0 kHz, self-oscillating, open');
            expect(within(stage('Filter')).getByText('1.0 kHz, self-oscillating')).toBeInTheDocument();
        });

        it.each([
            [0, 'Off', 'Drive 0.0'],
            [0.5, 'On', 'Drive 0.5'],
        ])('shows Voice at drive %f as %s', (voiceDrive, state, detail) => {
            renderFlow({ voiceDrive });
            expect(stagePrinting('Voice', state)).toHaveAccessibleName(`Voice, ${state}, ${detail}, open`);
        });

        it.each([
            [0, 'Off'],
            [0.25, '25%'],
        ])('shows Distortion at mix %f as %s', (distMix, state) => {
            renderFlow({ distMix, distDrive: 3, distTone: 0.5 });
            expect(stagePrinting('Distortion', state)).toHaveAccessibleName(
                `Distortion, ${state}, Drive 3.0, tone 50%, open`
            );
        });

        it.each([
            [0, 'Off'],
            [0.5, '50%'],
        ])('shows Compressor at mix %f as %s', (compMix, state) => {
            renderFlow({ compMix, compRatio: 7 });
            expect(stagePrinting('Compressor', state)).toHaveAccessibleName(`Compressor, ${state}, 7:1, -20 dB, open`);
        });

        it.each([
            [0, 'Plate'],
            [1, 'FDN'],
        ])('names the reverb stage Reverb for algorithm %i and says %s', (reverbType, algorithm) => {
            renderFlow({ reverbType, reverbMix: 0.3 });
            expect(stagePrinting('Reverb', '30%')).toHaveAccessibleName(`Reverb, 30%, ${algorithm}, decay 50%, open`);
        });

        it.each([
            [0, 'Off'],
            [0.2, '20%'],
        ])('shows Reverb at mix %f as %s', (reverbMix, state) => {
            renderFlow({ reverbMix });
            expect(stagePrinting('Reverb', state)).toHaveAccessibleName(`Reverb, ${state}, Plate, decay 50%, open`);
        });

        it.each([
            [0, 'Off', '0.0, 0.0, 0.0 dB'],
            [3, 'On', '0.0, 0.0, +3.0 dB'],
        ])('shows EQ with a high gain of %i dB as %s', (eqHighGain, state, detail) => {
            renderFlow({ eqLowGain: 0, eqMidGain: 0, eqHighGain });
            expect(stagePrinting('EQ', state)).toHaveAccessibleName(`EQ, ${state}, ${detail}, open`);
        });

        it.each([
            [0, 'Off'],
            [0.5, '50%'],
        ])('shows Delay at mix %f as %s', (delayMix, state) => {
            renderFlow({ delayMix, delayTime: 420 });
            expect(stagePrinting('Delay', state)).toHaveAccessibleName(`Delay, ${state}, 420 ms, feedback 35%, open`);
        });

        it('shows Chorus and Phaser mix percentages when active, else Off', () => {
            const { rerender } = renderFlow({ chorusMix: 0, phaserMix: 0 });
            expect(stagePrinting('Chorus', 'Off')).toHaveAccessibleName('Chorus, Off, 1.2 Hz, depth 40%, open');
            expect(stagePrinting('Phaser', 'Off')).toHaveAccessibleName('Phaser, Off, 0.5 Hz, depth 50%, open');

            rerender(<SignalFlowView patch={patch({ chorusMix: 0.4, phaserMix: 0.6 })} onOpen={vi.fn()} />);
            expect(stagePrinting('Chorus', '40%')).toHaveAccessibleName('Chorus, 40%, 1.2 Hz, depth 40%, open');
            expect(stagePrinting('Phaser', '60%')).toHaveAccessibleName('Phaser, 60%, 0.5 Hz, depth 50%, open');
        });

        it('shows Output as the master gain percentage, and its width under it', () => {
            renderFlow({ stereoWidth: 1.5, masterGain: 0.8 });
            expect(stagePrinting('Output', '80%')).toHaveAccessibleName('Output, 80%, Width 150%, open');
        });

        it.each([
            ['a mix at the engine threshold', { distMix: 0.001 }, 'Distortion', 'Off', 'Drive 0.0, tone 50%'],
            [
                'an EQ band at the engine threshold',
                { eqLowGain: -0.1, eqMidGain: 0, eqHighGain: 0 },
                'EQ',
                'Off',
                '\u22120.1, 0.0, 0.0 dB',
            ],
            ['a voice drive at the engine threshold', { voiceDrive: 0.001 }, 'Voice', 'Off', 'Drive 0.0'],
            ['a warp amount at the engine threshold', { warpMode: 1, warpAmount: 0.001 }, 'Warp', 'Off', '0%'],
        ])('leaves %s off, as the engine does', (_case, overrides, name, state, detail) => {
            renderFlow(overrides);
            expect(stagePrinting(name, state)).toHaveAccessibleName(`${name}, ${state}, ${detail}, open`);
        });

        it('prints each stage’s settings as words under its name', () => {
            renderFlow({ unisonVoices: 6, unisonDetune: 40, delayTime: 1500, filterCutoff: 800 });

            expect(within(stage('Oscillator')).getByText('6 voices, 40 ct')).toBeInTheDocument();
            expect(within(stage('Filter')).getByText('800 Hz, resonance 1.0')).toBeInTheDocument();
            expect(within(stage('Delay')).getByText('1.50 s, feedback 35%')).toBeInTheDocument();
        });

        it('says nothing under an oscillator with one voice', () => {
            renderFlow({ unisonVoices: 1 });
            expect(stage('Oscillator')).toHaveAccessibleName('Oscillator, Wavetable, open');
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
        it.each([
            ['Oscillator', { section: 'osc' }],
            ['Warp', { section: 'osc' }],
            ['Filter', { section: 'filter' }],
            ['Voice', { section: 'fx', effect: 'voice' }],
            ['Distortion', { section: 'fx', effect: 'distortion' }],
            ['Compressor', { section: 'fx', effect: 'compressor' }],
            ['Reverb', { section: 'fx', effect: 'reverb' }],
            ['Delay', { section: 'fx', effect: 'delay' }],
            ['Chorus', { section: 'fx', effect: 'chorus' }],
            ['Phaser', { section: 'fx', effect: 'phaser' }],
            ['EQ', { section: 'fx', effect: 'eq' }],
            ['Output', { section: 'fx', effect: 'output' }],
        ])('opens the place of the %s stage from its whole cell, one native button', (name, destination) => {
            const onOpen = vi.fn();
            renderFlow({}, onOpen);
            const button = stage(name);
            // A native button that can take focus is what Enter and Space press.
            expect(button.tagName).toBe('BUTTON');
            expect(button).toHaveAttribute('type', 'button');
            expect(button).not.toHaveAttribute('tabindex');
            // The key is as large as the cell it stands in.
            expect(button).toHaveClass('size-full');

            fireEvent.click(button);

            expect(onOpen.mock.calls).toEqual([[destination]]);
        });

        it('opens nothing from a layer’s name or a line of the way', () => {
            const onOpen = vi.fn();
            const { container } = renderFlow({ numLayers: 2 }, onOpen);
            fireEvent.click(screen.getByText('Layer 2'));
            fireEvent.click(container.querySelector('[data-flow-way]')!);
            expect(onOpen).not.toHaveBeenCalled();
        });
    });

    describe('how the stages are drawn', () => {
        it('tells a stage that is off from one that is on by its token colour, with no fade', () => {
            renderFlow({ distMix: 0, delayMix: 0.5 });

            expect(stage('Distortion')).toHaveClass('text-screen-label');
            expect(stage('Delay')).toHaveClass('text-text-primary');
            for (const button of screen.getAllByRole('button')) {
                expect(Array.from(button.classList).filter((name) => name.startsWith('opacity-'))).toEqual([]);
            }
        });

        it('draws the way as hidden lines that stand only where the grid has four columns', () => {
            const { container } = renderFlow({ numLayers: 2 });
            const lines = container.querySelectorAll('[data-flow-way]');

            // Three across the gaps of each of the three rows, two for each of the two turns back, the other
            // layer's line, and the two lengths of the line that adds the layers up.
            expect(lines).toHaveLength(9 + 6 + 1 + 2);
            for (const line of lines) {
                expect(line).toHaveAttribute('aria-hidden', 'true');
                expect(line).toHaveClass('pointer-events-none', 'hidden', '@min-[41rem]/flow:block');
                expect(line).toBeEmptyDOMElement();
            }
        });

        it('lays the stages out in one, two or four columns by the width of the screen', () => {
            renderFlow();

            for (const name of ['Layer 1 stages', 'Shared effects']) {
                expect(screen.getByRole('list', { name })).toHaveClass(
                    'grid',
                    'grid-cols-1',
                    '@min-[14.75rem]/flow:grid-cols-2',
                    '@min-[41rem]/flow:grid-cols-4'
                );
            }
        });

        it.each([
            [1, '[--flow-head:24px]'],
            [2, '[--flow-head:48px]'],
            [4, '[--flow-head:96px]'],
        ])('shares the height so that rows stand equal over %i layers', (numLayers, head) => {
            renderFlow({ numLayers });

            // The layers grow from their names' height and their own row gaps, the effects from theirs.
            expect(screen.getByRole('list', { name: 'Layers' })).toHaveClass(
                'grow',
                head,
                'basis-[calc(var(--flow-head)+var(--flow-gaps)*18px)]'
            );
            expect(screen.getByRole('list', { name: 'Shared effects' })).toHaveClass(
                'grow-[2]',
                'basis-[calc((var(--flow-gaps)*2+1)*18px)]'
            );
        });

        it('cuts no words: names, states, settings and the sentence wrap', () => {
            renderFlow({ numLayers: 2 });
            const group = screen.getByRole('group', { name: 'Signal flow' });

            expect(group.querySelectorAll('.truncate, .whitespace-nowrap, .shrink-0 > .truncate')).toHaveLength(0);
            expect(within(stage('Oscillator')).getByText('Oscillator').parentElement).toHaveClass('flex-wrap');
            expect(screen.getByText('Patch settings may differ from individual layers').parentElement).toHaveClass(
                'flex-wrap',
                'min-h-6'
            );
        });

        it('starts the layers’ names where the stages’ words start', () => {
            renderFlow({ numLayers: 2 });

            // A stage keeps 6px clear of its words on the left, and so does each name.
            expect(stage('Oscillator')).toHaveClass('px-1.5');
            for (const name of ['Layer 1', 'Layer 2']) {
                expect(screen.getByText(name)).toHaveClass('pl-1.5');
            }
        });

        it('stands on the screen', () => {
            renderFlow();
            expect(screen.getByRole('group', { name: 'Signal flow' })).toHaveClass('daw-screen');
        });

        it('lays the focus ring of forced colours on the stage’s own edge', () => {
            renderFlow();

            for (const button of screen.getAllByRole('button')) {
                expect(button).toHaveClass(
                    'forced-colors:focus-visible:outline-2',
                    'forced-colors:focus-visible:-outline-offset-2'
                );
            }
        });

        it('gives up a picture, not the words or the key, in a row too low for it', () => {
            const { container } = renderFlow();

            for (const button of screen.getAllByRole('button')) {
                expect(button).toHaveClass('min-h-10');
            }
            for (const canvas of container.querySelectorAll('canvas')) {
                expect(canvas).toHaveAttribute('aria-hidden', 'true');
                expect(canvas).toHaveClass('[@container_(height<29px)]:hidden');
                expect(canvas.parentElement).toHaveClass('[container-type:size]');
            }
        });

        it('gives every stage an edge of its own under forced colours', () => {
            renderFlow();

            for (const button of screen.getAllByRole('button')) {
                expect(button).toHaveClass('forced-colors:border', 'forced-colors:border-[ButtonBorder]');
            }
        });

        it('rings a focused stage with one solid line inside it', () => {
            renderFlow();

            for (const button of screen.getAllByRole('button')) {
                expect(button).toHaveClass(
                    'focus-visible:outline-1',
                    'focus-visible:-outline-offset-1',
                    'focus-visible:outline-ring',
                    'focus-visible:outline-solid'
                );
            }
        });

        it('keeps every layer’s line when four layers play', () => {
            renderFlow({ numLayers: 4, activeLayer: 3 });

            expect(layerLines()).toHaveLength(4);
            expect(within(layerLines()[3]!).getByText('Layer 4')).toBeInTheDocument();
            expect(within(layerLines()[3]!).getAllByRole('button')).toHaveLength(4);
        });

        it('takes its own colours from the theme’s classes, with no inline style', () => {
            const { container } = renderFlow();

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
