import { type ReactElement } from 'react';

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, it, expect, vi } from 'vitest';

import { type RotaryKnobComponent } from '#/components/daw/RotaryKnob';

import { DEFAULT_PATCH as F } from '../../../models/FermenterPatch';
import { EffectsSection } from '../EffectsSection';

// Capture the most recent props handed to the EQ curve so its paramId → onParam routing can be asserted
// without rendering the real canvas.
let eqProps: {
    onParamChange?: (id: string, v: number) => void;
    width?: number;
    onActiveBandChange?: (band: 'low' | 'mid' | 'high' | null) => void;
};

vi.mock('#/components/daw/visualizers/EQCurve', () => ({
    EQCurve: (props: typeof eqProps) => {
        eqProps = props;
        return <div role="img" aria-label="drag band dots to adjust" />;
    },
}));

// Test-only Knob: surfaces paramId + value and invokes onChange on click, so we
// can assert the section's param→callback routing without the real drag logic.
function TestKnob({
    paramId,
    value,
    onChange,
    label,
}: {
    paramId?: string;
    value: number;
    onChange: (v: number) => void;
    label?: string;
}): ReactElement {
    return (
        <button
            type="button"
            data-testid="knob"
            data-paramid={paramId}
            data-value={value}
            onClick={() => onChange(0.9)}
        >
            {label ?? 'knob'}
        </button>
    );
}

const knob = TestKnob as unknown as RotaryKnobComponent;

function baseProps(overrides: Record<string, unknown> = {}) {
    return {
        rotaryKnob: knob,
        voiceDrive: F.voiceDrive,
        reverbType: F.reverbType,
        reverbMix: F.reverbMix,
        reverbDecay: F.reverbDecay,
        delayTime: F.delayTime,
        delayFeedback: F.delayFeedback,
        delayMix: F.delayMix,
        chorusRate: F.chorusRate,
        chorusDepth: F.chorusDepth,
        chorusMix: F.chorusMix,
        phaserRate: F.phaserRate,
        phaserDepth: F.phaserDepth,
        phaserMix: F.phaserMix,
        distDrive: F.distDrive,
        distTone: F.distTone,
        distMix: F.distMix,
        compThreshold: F.compThreshold,
        compRatio: F.compRatio,
        compAttack: F.compAttack,
        compRelease: F.compRelease,
        compMix: F.compMix,
        stereoWidth: F.stereoWidth,
        masterGain: F.masterGain,
        eqLowFreq: F.eqLowFreq,
        eqLowGain: F.eqLowGain,
        eqLowQ: F.eqLowQ,
        eqMidFreq: F.eqMidFreq,
        eqMidGain: F.eqMidGain,
        eqMidQ: F.eqMidQ,
        eqHighFreq: F.eqHighFreq,
        eqHighGain: F.eqHighGain,
        eqHighQ: F.eqHighQ,
        onParam: vi.fn(),
        readPatchValue: () => 0,
        ...overrides,
    };
}

function renderSection(overrides: Record<string, unknown> = {}) {
    const onParam = overrides.onParam ?? vi.fn();
    const props = { ...baseProps({ ...overrides, onParam }) };
    return { onParam, ...render(<EffectsSection {...props} />) };
}

/** The chain's key for an effect, whose name also carries what the effect is doing. */
function chainKey(effect: string): HTMLElement {
    return screen.getByRole('button', { name: new RegExp(`^${effect},`, 'u') });
}

/** Choose an effect in the chain and return all knobs rendered afterwards. */
function selectTab(effect: string): HTMLElement[] {
    fireEvent.click(chainKey(effect));
    return screen.getAllByTestId('knob');
}

function knobByParamId(knobs: HTMLElement[], paramId: string): HTMLElement | undefined {
    return knobs.find((k) => k.dataset.paramid === paramId);
}

describe('EffectsSection', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });
    describe('the effect chain', () => {
        it('presses Distortion by default and shows its knobs', () => {
            renderSection();
            expect(chainKey('Distortion')).toHaveAttribute('aria-pressed', 'true');
            const knobs = screen.getAllByTestId('knob');
            // Distortion exposes Drive, Tone, Mix.
            expect(knobs.some((k) => k.dataset.paramid === 'distMix')).toBe(true);
            expect(knobs.some((k) => k.dataset.paramid === 'distDrive')).toBe(true);
            expect(knobs.some((k) => k.dataset.paramid === 'distTone')).toBe(true);
        });

        it('shows only the chosen effect’s knobs after its chain key is pressed', () => {
            renderSection();
            // Dist is active → no comp knobs yet.
            expect(screen.queryAllByTestId('knob').some((k) => k.dataset.paramid === 'compRatio')).toBe(false);

            fireEvent.click(chainKey('Compressor'));
            expect(screen.getAllByTestId('knob').some((k) => k.dataset.paramid === 'compRatio')).toBe(true);
            expect(screen.getAllByTestId('knob').some((k) => k.dataset.paramid === 'distMix')).toBe(false);
        });

        it('names each key of the chain with what the effect is doing, in the engine’s order', () => {
            renderSection({ voiceDrive: 2, reverbMix: 0.2, masterGain: 0.84, eqMidGain: -3 });

            const keys = screen.getByRole('group', { name: 'Effect chain' }).querySelectorAll('button');
            expect(Array.from(keys, (key) => key.getAttribute('aria-label'))).toEqual([
                'Voice, On',
                'Distortion, Off',
                'Compressor, Off',
                'Reverb, 20%',
                'Delay, Off',
                'Chorus, Off',
                'Phaser, Off',
                'EQ, On',
                'Output, 84%',
            ]);
        });

        it('routes the voice drive knob to onParam', () => {
            const onParam = vi.fn();
            renderSection({ onParam });
            const knobs = selectTab('Voice');

            fireEvent.click(knobByParamId(knobs, 'voiceDrive')!);
            expect(onParam).toHaveBeenLastCalledWith('voiceDrive', 0.9);
        });
    });

    describe('distortion tab', () => {
        it('routes the Mix/Drive/Tone knobs to onParam with the right keys', () => {
            const onParam = vi.fn();
            renderSection({ onParam });
            const knobs = screen.getAllByTestId('knob');

            fireEvent.click(knobs.find((k) => k.dataset.paramid === 'distMix')!);
            expect(onParam).toHaveBeenLastCalledWith('distMix', 0.9);
            fireEvent.click(knobs.find((k) => k.dataset.paramid === 'distDrive')!);
            expect(onParam).toHaveBeenLastCalledWith('distDrive', 0.9);
            fireEvent.click(knobs.find((k) => k.dataset.paramid === 'distTone')!);
            expect(onParam).toHaveBeenLastCalledWith('distTone', 0.9);
        });
    });

    describe('compressor tab', () => {
        it('routes Mix/Thresh/Ratio/Attack/Release knobs to onParam', () => {
            const onParam = vi.fn();
            renderSection({ onParam });
            const knobs = selectTab('Compressor');

            for (const paramId of ['compMix', 'compThreshold', 'compRatio', 'compAttack', 'compRelease']) {
                const k = knobByParamId(knobs, paramId);
                expect(k, `expected ${paramId} knob`).toBeTruthy();
                fireEvent.click(k!);
                expect(onParam).toHaveBeenLastCalledWith(paramId, 0.9);
            }
        });
    });

    describe('reverb tab', () => {
        /// Regression (fermenter audit F3): the Plate/FDN toggle wrote the
        /// literal loop index `i`, so selecting FDN must emit 1 (not 0).
        it('writes reverbType=0 for Plate and reverbType=1 for FDN', () => {
            const onParam = vi.fn();
            renderSection({ reverbType: 1, onParam });
            selectTab('Reverb');

            fireEvent.click(screen.getByRole('button', { name: 'Plate' }));
            expect(onParam).toHaveBeenLastCalledWith('reverbType', 0);
            fireEvent.click(screen.getByRole('button', { name: 'FDN' }));
            expect(onParam).toHaveBeenLastCalledWith('reverbType', 1);
        });

        it('routes Mix/Decay knobs to onParam', () => {
            const onParam = vi.fn();
            renderSection({ onParam });
            const knobs = selectTab('Reverb');
            fireEvent.click(knobByParamId(knobs, 'reverbMix')!);
            expect(onParam).toHaveBeenLastCalledWith('reverbMix', 0.9);
            fireEvent.click(knobByParamId(knobs, 'reverbDecay')!);
            expect(onParam).toHaveBeenLastCalledWith('reverbDecay', 0.9);
        });

        it('rounds reverbType before comparing to toggle index', () => {
            const onParam = vi.fn();
            // 0.6 rounds to 1 → FDN is the selected toggle.
            renderSection({ reverbType: 0.6, onParam });
            selectTab('Reverb');
            // The load-bearing check: clicking Plate still writes 0 regardless
            // of how the incoming reverbType was rounded.
            fireEvent.click(screen.getByRole('button', { name: 'Plate' }));
            expect(onParam).toHaveBeenLastCalledWith('reverbType', 0);
        });
    });

    describe('delay tab', () => {
        it('routes Mix/Time/Feedback knobs to onParam', () => {
            const onParam = vi.fn();
            renderSection({ onParam });
            const knobs = selectTab('Delay');
            fireEvent.click(knobByParamId(knobs, 'delayMix')!);
            expect(onParam).toHaveBeenLastCalledWith('delayMix', 0.9);
            fireEvent.click(knobByParamId(knobs, 'delayTime')!);
            expect(onParam).toHaveBeenLastCalledWith('delayTime', 0.9);
            fireEvent.click(knobByParamId(knobs, 'delayFeedback')!);
            expect(onParam).toHaveBeenLastCalledWith('delayFeedback', 0.9);
        });
    });

    describe('chorus and phaser', () => {
        it('routes chorus and phaser knobs to onParam', () => {
            const onParam = vi.fn();
            renderSection({ onParam });
            const knobs = selectTab('Chorus');
            fireEvent.click(knobByParamId(knobs, 'chorusMix')!);
            expect(onParam).toHaveBeenLastCalledWith('chorusMix', 0.9);
            fireEvent.click(knobByParamId(knobs, 'chorusRate')!);
            expect(onParam).toHaveBeenLastCalledWith('chorusRate', 0.9);
            fireEvent.click(knobByParamId(knobs, 'chorusDepth')!);
            expect(onParam).toHaveBeenLastCalledWith('chorusDepth', 0.9);
            const phaserKnobs = selectTab('Phaser');
            fireEvent.click(knobByParamId(phaserKnobs, 'phaserMix')!);
            expect(onParam).toHaveBeenLastCalledWith('phaserMix', 0.9);
            fireEvent.click(knobByParamId(phaserKnobs, 'phaserRate')!);
            expect(onParam).toHaveBeenLastCalledWith('phaserRate', 0.9);
            fireEvent.click(knobByParamId(phaserKnobs, 'phaserDepth')!);
            expect(onParam).toHaveBeenLastCalledWith('phaserDepth', 0.9);
        });
    });

    describe('knob reset', () => {
        const changed = {
            voiceDrive: 3,
            distDrive: 3,
            distTone: 0.9,
            distMix: 0.7,
            compThreshold: -5,
            compRatio: 9,
            compAttack: 50,
            compRelease: 500,
            compMix: 0.7,
            reverbDecay: 0.9,
            reverbMix: 0.7,
            delayTime: 900,
            delayFeedback: 0.7,
            delayMix: 0.7,
            chorusRate: 3,
            chorusDepth: 0.9,
            chorusMix: 0.7,
            phaserRate: 3,
            phaserDepth: 0.9,
            phaserMix: 0.7,
            stereoWidth: 1.5,
            masterGain: 0.4,
        };

        it.each([
            ['Voice', 'Voice drive', 'voiceDrive', 0],
            ['Distortion', 'Distortion drive', 'distDrive', 0],
            ['Distortion', 'Distortion tone', 'distTone', 0.5],
            ['Distortion', 'Distortion mix', 'distMix', 0],
            ['Compressor', 'Compressor threshold', 'compThreshold', -20],
            ['Compressor', 'Compressor ratio', 'compRatio', 4],
            ['Compressor', 'Compressor attack', 'compAttack', 10],
            ['Compressor', 'Compressor release', 'compRelease', 100],
            ['Compressor', 'Compressor mix', 'compMix', 0],
            ['Reverb', 'Reverb decay', 'reverbDecay', 0.5],
            ['Reverb', 'Reverb mix', 'reverbMix', 0.2],
            ['Delay', 'Delay time', 'delayTime', 375],
            ['Delay', 'Delay feedback', 'delayFeedback', 0.35],
            ['Delay', 'Delay mix', 'delayMix', 0],
            ['Chorus', 'Chorus rate', 'chorusRate', 1.2],
            ['Chorus', 'Chorus depth', 'chorusDepth', 0.4],
            ['Chorus', 'Chorus mix', 'chorusMix', 0],
            ['Phaser', 'Phaser rate', 'phaserRate', 0.5],
            ['Phaser', 'Phaser depth', 'phaserDepth', 0.5],
            ['Phaser', 'Phaser mix', 'phaserMix', 0],
            ['Output', 'Output width', 'stereoWidth', 1],
            ['Output', 'Output master', 'masterGain', 1],
        ])('resets %s’s %s on a double click to the definition of %s', (effect, name, key, value) => {
            const onParam = vi.fn();
            renderSection({ ...changed, onParam, rotaryKnob: undefined });
            fireEvent.click(chainKey(effect));

            fireEvent.doubleClick(screen.getByRole('slider', { name }));

            expect(onParam.mock.calls).toEqual([[key, value]]);
        });
    });

    describe('effect pictures', () => {
        const picture = (): HTMLElement => screen.getByRole('img');

        /** A picture 400 by 228, whose plot runs from 28 to 208 down it. */
        function sizedPicture(): HTMLElement {
            const canvas = picture();
            vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 228));
            canvas.setPointerCapture = vi.fn();
            canvas.releasePointerCapture = vi.fn();
            return canvas;
        }

        function drag(from: [number, number], to: [number, number]): void {
            const canvas = sizedPicture();
            fireEvent.pointerDown(canvas, { button: 0, pointerId: 1, clientX: from[0], clientY: from[1] });
            fireEvent.pointerMove(canvas, { pointerId: 1, clientX: to[0], clientY: to[1] });
            fireEvent.pointerUp(canvas, { pointerId: 1, clientX: to[0], clientY: to[1] });
        }

        it('keeps the drawing 1px free of the display’s edge', () => {
            renderSection();

            expect(picture()).toHaveClass('[clip-path:inset(1px)]');
        });

        it('drags the distortion drive up and down from the value held at the press', () => {
            const onParam = vi.fn();
            renderSection({ onParam, distDrive: 2 });

            // Half the plot's height is half the drive's range.
            drag([100, 100], [100, 10]);

            expect(onParam.mock.calls).toEqual([['distDrive', 7]]);
        });

        it('writes nothing for a press that never moves', () => {
            const onParam = vi.fn();
            // A macro can leave a value between the drag's steps, which a press must not round.
            renderSection({ onParam, compThreshold: -20.4 });
            fireEvent.click(chainKey('Compressor'));

            drag([100, 100], [100, 100]);

            expect(onParam).not.toHaveBeenCalled();
        });

        it('drags the compressor threshold from the value held at the press, wherever the press is', () => {
            const onParam = vi.fn();
            renderSection({ onParam });
            fireEvent.click(chainKey('Compressor'));

            // A tenth of the plot's height down is 6 dB of its 60.
            drag([100, 100], [100, 118]);

            expect(onParam.mock.calls).toEqual([['compThreshold', -26]]);
        });

        it('drags the delay time from a press near the first repeat, without a jump', () => {
            const onParam = vi.fn();
            renderSection({ onParam, delayTime: 500, delayMix: 0.5 });
            fireEvent.click(chainKey('Delay'));

            drag([108, 200], [208, 200]);

            expect(onParam.mock.calls).toEqual([['delayTime', 1000]]);
        });

        it('drags the delay feedback from a press at the first repeat’s height, away from it', () => {
            const onParam = vi.fn();
            renderSection({ onParam, delayTime: 500, delayMix: 0.5 });
            fireEvent.click(chainKey('Delay'));

            drag([300, 118], [300, 136]);

            expect(onParam.mock.calls).toEqual([['delayFeedback', 0.25]]);
        });

        // A first repeat at 500 ms stands 100px across, to y 28 while the delay is off and 118 at a mix of 0.5.
        it.each([
            { delayMix: 0, tip: 28 },
            { delayMix: 0.5, tip: 118 },
        ])('keeps the delay as it is on a press at its drawn tip, at a mix of $delayMix', ({ delayMix, tip }) => {
            const onParam = vi.fn();
            renderSection({ onParam, delayTime: 500, delayMix });
            fireEvent.click(chainKey('Delay'));

            drag([100, tip], [100, tip]);
            drag([200, tip], [200, tip]);

            expect(onParam).not.toHaveBeenCalled();
        });

        it.each([
            { delayMix: 0, tip: 28 },
            { delayMix: 0.5, tip: 118 },
        ])(
            'drags the delay time from the first repeat’s tip and the feedback from its height, at a mix of $delayMix',
            ({ delayMix, tip }) => {
                const onParam = vi.fn();
                renderSection({ onParam, delayTime: 500, delayFeedback: 0.35, delayMix });
                fireEvent.click(chainKey('Delay'));

                drag([100, tip], [200, tip]);
                // A tenth of the plot's height down, from a press at the tip's height away from the repeat.
                drag([200, tip], [200, tip + 18]);

                expect(onParam.mock.calls).toEqual([
                    ['delayTime', 1000],
                    ['delayFeedback', 0.25],
                ]);
            }
        );

        it('puts the held value back on Escape', () => {
            // The store holds what was written: a value it does not hold is left as changed elsewhere.
            let stored = 2;
            const onParam = vi.fn((_key: string, value: number) => {
                stored = value;
            });
            renderSection({ onParam, distDrive: 2, readPatchValue: () => stored });
            const canvas = sizedPicture();

            fireEvent.pointerDown(canvas, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
            fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 100, clientY: 90 });
            fireEvent.keyDown(window, { key: 'Escape' });

            // 10 of the plot's 180 pixels are 10/180 of the drive's 0 to 10: 0.56 up from 2, to a tenth.
            expect(onParam.mock.calls).toEqual([
                ['distDrive', 2.6],
                ['distDrive', 2],
            ]);
        });

        it('puts a value back that the store bounded when it was written', () => {
            let stored = 2;
            const onParam = vi.fn((_key: string, value: number) => {
                stored = value;
            });
            onParam.mockImplementationOnce(() => {
                stored = 2.4;
            });
            renderSection({ onParam, distDrive: 2, readPatchValue: () => stored });
            const canvas = sizedPicture();

            fireEvent.pointerDown(canvas, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
            fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 100, clientY: 90 });
            fireEvent.keyDown(window, { key: 'Escape' });

            expect(onParam.mock.calls).toEqual([
                ['distDrive', 2.6],
                ['distDrive', 2],
            ]);
        });

        /// The engine compressor boosts its output by makeup = (1 − 1/ratio)·(−threshold)/2 for ratio > 1
        /// (crates/daw-dsp/src/fermenter/effects.rs); the picture has to include it (#4865).
        it.each([
            [-20, 4, '+7.5 dB'],
            [-60, 20, '+28.5 dB'],
            [-20, 1, '0.0 dB'],
        ])('names the engine’s makeup at %i dB and %i:1', (compThreshold, compRatio, makeup) => {
            renderSection({ compThreshold, compRatio, compMix: 1 });
            fireEvent.click(chainKey('Compressor'));

            expect(picture().getAttribute('aria-label')).toContain(`makeup ${makeup}`);
        });

        it.each(['Reverb', 'Output'])('has no picture for %s', (effect) => {
            renderSection();
            fireEvent.click(chainKey(effect));

            expect(screen.queryByRole('img')).toBeNull();
        });
    });

    describe('EQ visualizer onParamChange routing', () => {
        it('maps all nine eq band ids to onParam and ignores unknown', () => {
            const onParam = vi.fn();
            renderSection({ onParam });
            fireEvent.click(chainKey('EQ'));
            eqProps.onParamChange!('eq-low-gain', 2);
            expect(onParam).toHaveBeenLastCalledWith('eqLowGain', 2);
            eqProps.onParamChange!('eq-low-freq', 120);
            expect(onParam).toHaveBeenLastCalledWith('eqLowFreq', 120);
            eqProps.onParamChange!('eq-low-q', 0.7);
            expect(onParam).toHaveBeenLastCalledWith('eqLowQ', 0.7);
            eqProps.onParamChange!('eq-mid-gain', -3);
            expect(onParam).toHaveBeenLastCalledWith('eqMidGain', -3);
            eqProps.onParamChange!('eq-mid-freq', 900);
            expect(onParam).toHaveBeenLastCalledWith('eqMidFreq', 900);
            eqProps.onParamChange!('eq-mid-q', 1.2);
            expect(onParam).toHaveBeenLastCalledWith('eqMidQ', 1.2);
            eqProps.onParamChange!('eq-high-gain', 1);
            expect(onParam).toHaveBeenLastCalledWith('eqHighGain', 1);
            eqProps.onParamChange!('eq-high-freq', 7000);
            expect(onParam).toHaveBeenLastCalledWith('eqHighFreq', 7000);
            eqProps.onParamChange!('eq-high-q', 0.9);
            expect(onParam).toHaveBeenLastCalledWith('eqHighQ', 0.9);
            const calls = onParam.mock.calls.length;
            eqProps.onParamChange!('eq-unknown', 1);
            expect(onParam.mock.calls.length).toBe(calls);
        });

        it('passes undefined eq props through to the curve as defaults', () => {
            const onParam = vi.fn();
            // Omit all eq* props → defaults must be applied (eqLowFreq 100, etc).
            render(
                <EffectsSection
                    {...{
                        ...baseProps({ onParam }),
                        eqLowFreq: undefined,
                        eqLowGain: undefined,
                        eqLowQ: undefined,
                        eqMidFreq: undefined,
                        eqMidGain: undefined,
                        eqMidQ: undefined,
                        eqHighFreq: undefined,
                        eqHighGain: undefined,
                        eqHighQ: undefined,
                    }}
                />
            );
            fireEvent.click(chainKey('EQ'));
            // Routing still works with defaults in play.
            eqProps.onParamChange!('eq-low-freq', 200);
            expect(onParam).toHaveBeenLastCalledWith('eqLowFreq', 200);
        });

        it('renders persistent Low/Mid/High readouts and highlights the active band', () => {
            renderSection({
                eqLowFreq: 120,
                eqLowGain: 3.5,
                eqLowQ: 0.8,
                eqMidFreq: 1250,
                eqMidGain: -2,
                eqMidQ: 1.4,
                eqHighFreq: 8000,
                eqHighGain: 0,
                eqHighQ: 1,
            });
            fireEvent.click(chainKey('EQ'));

            const lowRow = screen.getByTestId('eq-band-readout-low');
            const midRow = screen.getByTestId('eq-band-readout-mid');
            const highRow = screen.getByTestId('eq-band-readout-high');

            expect(lowRow).toHaveTextContent('Low');
            expect(lowRow).toHaveTextContent('120 Hz');
            expect(lowRow).toHaveTextContent('+3.5 dB');
            expect(lowRow).toHaveTextContent('Q 0.8');

            expect(midRow).toHaveTextContent('Mid');
            expect(midRow).toHaveTextContent('1.3 kHz');
            expect(midRow).toHaveTextContent('-2.0 dB');
            expect(midRow).toHaveTextContent('Q 1.4');

            expect(highRow).toHaveTextContent('High');
            expect(highRow).toHaveTextContent('8.0 kHz');
            expect(highRow).toHaveTextContent('0.0 dB');
            expect(highRow).toHaveTextContent('Q 1.0');

            expect(midRow).not.toHaveAttribute('data-active');

            act(() => {
                eqProps.onActiveBandChange?.('mid');
            });
            expect(midRow).toHaveAttribute('data-active', 'true');
            expect(lowRow).not.toHaveAttribute('data-active');

            act(() => {
                eqProps.onActiveBandChange?.(null);
            });
            expect(midRow).not.toHaveAttribute('data-active');
        });

        it('expands the EQ curve width beyond 280px when the container is wider', () => {
            let resizeCallback: ResizeObserverCallback | undefined;
            class MockResizeObserver {
                constructor(callback: ResizeObserverCallback) {
                    resizeCallback = callback;
                }
                observe(): void {}
                unobserve(): void {}
                disconnect(): void {}
            }
            vi.stubGlobal('ResizeObserver', MockResizeObserver);

            renderSection();
            fireEvent.click(chainKey('EQ'));

            act(() => {
                resizeCallback?.(
                    [{ contentRect: { width: 460, height: 140 } } as ResizeObserverEntry],
                    {} as ResizeObserver
                );
            });

            expect(eqProps.width).toBe(460);
        });
    });

    describe('output', () => {
        it('formats the stereoWidth readout as Mono when below 1%', () => {
            renderSection({ stereoWidth: 0.005 });
            fireEvent.click(chainKey('Output'));
            expect(screen.getByText('Mono')).toBeInTheDocument();
        });

        it('formats the stereoWidth readout as a whole-number percentage', () => {
            renderSection({ stereoWidth: 1.235 });
            fireEvent.click(chainKey('Output'));
            // 1.235 * 100 = 123.5 → rounds to 124
            expect(screen.getByText('124%')).toBeInTheDocument();
        });

        it('formats the masterGain readout as a whole-number percentage', () => {
            renderSection({ masterGain: 0.837 });
            fireEvent.click(chainKey('Output'));
            // 0.837 * 100 = 83.7 → toFixed(0) → "84"
            const knobRow = screen.getByRole('group', { name: 'Output controls' });
            expect(within(knobRow).getByText('84%')).toBeInTheDocument();
        });

        it('routes the stereoWidth and masterGain knobs to onParam', () => {
            const onParam = vi.fn();
            renderSection({ onParam });
            fireEvent.click(chainKey('Output'));
            const knobs = screen.getAllByTestId('knob');
            fireEvent.click(knobs.find((k) => k.dataset.paramid === 'stereoWidth')!);
            expect(onParam).toHaveBeenLastCalledWith('stereoWidth', 0.9);
            fireEvent.click(knobs.find((k) => k.dataset.paramid === 'masterGain')!);
            expect(onParam).toHaveBeenLastCalledWith('masterGain', 0.9);
        });

        it('renders Output with the real RotaryKnob when no override is given', () => {
            // When no rotaryKnob override is given, the master tab renders two
            // knobs using the real RotaryKnob import. A typo in the tone
            // selection would still default to 'neutral' — we assert rendering
            // succeeds without throwing.
            const props = { ...baseProps({}), rotaryKnob: undefined };
            delete (props as Record<string, unknown>).rotaryKnob;
            render(<EffectsSection {...props} />);
            fireEvent.click(chainKey('Output'));
            // The master tab's stereoWidth readout appears once the tab is active.
            expect(screen.getByText('Width')).toBeInTheDocument();
        });
    });
});
