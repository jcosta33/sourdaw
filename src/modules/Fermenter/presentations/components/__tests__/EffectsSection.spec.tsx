import { type ReactElement } from 'react';

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, it, expect, vi } from 'vitest';

import { type RotaryKnobComponent } from '#/components/daw/RotaryKnob';

import { DEFAULT_PATCH as F } from '../../../models/FermenterPatch';
import { EffectsSection } from '../EffectsSection';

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
        vi.restoreAllMocks();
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
            eqLowFreq: 200,
            eqLowGain: 5,
            eqLowQ: 3,
            eqMidFreq: 2000,
            eqMidGain: 5,
            eqMidQ: 3,
            eqHighFreq: 5000,
            eqHighGain: 5,
            eqHighQ: 3,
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
            ['EQ', 'EQ low frequency', 'eqLowFreq', 100],
            ['EQ', 'EQ low gain', 'eqLowGain', 0],
            ['EQ', 'EQ low Q', 'eqLowQ', 1],
            ['EQ', 'EQ mid frequency', 'eqMidFreq', 1000],
            ['EQ', 'EQ mid gain', 'eqMidGain', 0],
            ['EQ', 'EQ mid Q', 'eqMidQ', 1],
            ['EQ', 'EQ high frequency', 'eqHighFreq', 8000],
            ['EQ', 'EQ high gain', 'eqHighGain', 0],
            ['EQ', 'EQ high Q', 'eqHighQ', 1],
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

        // At 400 by 228 the three flat bands' dots stand at y 118: low x 93, mid x 227, high x 347.
        it.each([
            ['the low gain up', [90, 120], [90, 100], [['eqLowGain', 5.5]]],
            [
                'the mid frequency and gain, frequency by the logarithmic axis',
                [230, 110],
                [270, 128],
                [
                    ['eqMidFreq', 1995],
                    ['eqMidGain', -5],
                ],
            ],
            ['the low frequency to the knob’s end', [93, 118], [493, 118], [['eqLowFreq', 500]]],
            ['the high gain to the knob’s end', [347, 118], [347, -100], [['eqHighGain', 24]]],
            [
                'the high frequency and gain together',
                [347, 118],
                [327, 100],
                [
                    ['eqHighFreq', 5664],
                    ['eqHighGain', 5],
                ],
            ],
        ] as const)('drags %s from the held values of the nearest band', (_case, from, to, calls) => {
            const onParam = vi.fn();
            renderSection({ onParam });
            fireEvent.click(chainKey('EQ'));

            drag([from[0], from[1]], [to[0], to[1]]);

            expect(onParam.mock.calls).toEqual(calls);
        });

        it('takes the band nearest both ways, where two share a frequency', () => {
            const onParam = vi.fn();
            renderSection({ onParam, eqLowFreq: 200, eqMidFreq: 200, eqMidGain: 12 });
            fireEvent.click(chainKey('EQ'));

            // Both dots stand at x 133, the mid one at y 73 and the low one at y 118.
            drag([133, 80], [133, 71]);

            expect(onParam.mock.calls).toEqual([['eqMidGain', 14.5]]);
        });

        it('writes nothing for a press on the EQ that never moves', () => {
            const onParam = vi.fn();
            renderSection({ onParam });
            fireEvent.click(chainKey('EQ'));

            drag([200, 60], [200, 60]);

            expect(onParam).not.toHaveBeenCalled();
        });

        it('puts both of an EQ band’s held values back on Escape', () => {
            const stored: Record<string, number> = { eqMidFreq: 1000, eqMidGain: 0 };
            const onParam = vi.fn((key: string, value: number) => {
                stored[key] = value;
            });
            renderSection({ onParam, readPatchValue: (key: string) => stored[key] });
            fireEvent.click(chainKey('EQ'));
            const canvas = sizedPicture();

            fireEvent.pointerDown(canvas, { button: 0, pointerId: 1, clientX: 230, clientY: 110 });
            fireEvent.pointerMove(canvas, { pointerId: 1, clientX: 270, clientY: 128 });
            fireEvent.keyDown(window, { key: 'Escape' });

            expect(onParam.mock.calls).toEqual([
                ['eqMidFreq', 1995],
                ['eqMidGain', -5],
                ['eqMidFreq', 1000],
                ['eqMidGain', 0],
            ]);
        });

        it.each(['Reverb', 'Output'])('has no picture for %s', (effect) => {
            renderSection();
            fireEvent.click(chainKey(effect));

            expect(screen.queryByRole('img')).toBeNull();
        });
    });

    describe('EQ tab', () => {
        const EQ_KNOBS = [
            ['EQ low frequency', 'eqLowFreq'],
            ['EQ low gain', 'eqLowGain'],
            ['EQ low Q', 'eqLowQ'],
            ['EQ mid frequency', 'eqMidFreq'],
            ['EQ mid gain', 'eqMidGain'],
            ['EQ mid Q', 'eqMidQ'],
            ['EQ high frequency', 'eqHighFreq'],
            ['EQ high gain', 'eqHighGain'],
            ['EQ high Q', 'eqHighQ'],
        ] as const;

        it('routes each of the nine EQ knobs to onParam under its own key', () => {
            const onParam = vi.fn();
            renderSection({ onParam });
            const knobs = selectTab('EQ');

            expect(knobs.map((k) => k.dataset.paramid)).toEqual(EQ_KNOBS.map(([, key]) => key));
            for (const [, key] of EQ_KNOBS) {
                fireEvent.click(knobByParamId(knobs, key)!);
                expect(onParam).toHaveBeenLastCalledWith(key, 0.9);
            }
        });

        it('shows the definitions’ values for EQ props left undefined', () => {
            const unset = Object.fromEntries(EQ_KNOBS.map(([, key]) => [key, undefined]));
            renderSection({ ...unset, rotaryKnob: undefined });
            fireEvent.click(chainKey('EQ'));

            const shown = EQ_KNOBS.map(([name]) =>
                Number(screen.getByRole('slider', { name }).getAttribute('aria-valuenow'))
            );
            expect(shown).toEqual([100, 0, 1, 1000, 0, 1, 8000, 0, 1]);
        });

        it('gives each knob its definition’s travel', () => {
            renderSection({ rotaryKnob: undefined });
            fireEvent.click(chainKey('EQ'));

            const travel = EQ_KNOBS.map(([name]) => {
                const slider = screen.getByRole('slider', { name });
                return [Number(slider.getAttribute('aria-valuemin')), Number(slider.getAttribute('aria-valuemax'))];
            });
            const gain = [-24, 24];
            const q = [0.1, 10];
            expect(travel).toEqual([[20, 500], gain, q, [200, 8000], gain, q, [2000, 20000], gain, q]);
        });

        it('prints each band’s frequency, gain and Q in its own group', () => {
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
            const controls = screen.getByRole('group', { name: 'EQ controls' });

            for (const [band, texts] of [
                ['Low', ['120 Hz', '+3.5 dB', '0.8']],
                ['Mid', ['1.3 kHz', '−2.0 dB', '1.4']],
                ['High', ['8.0 kHz', '0.0 dB', '1.0']],
            ] as const) {
                const group = within(controls).getByRole('group', { name: band });
                for (const text of texts) {
                    expect(within(group).getByText(text)).toBeInTheDocument();
                }
            }
        });

        it('lays the three bands in equal parts, a groove between two', () => {
            renderSection();
            fireEvent.click(chainKey('EQ'));
            const controls = screen.getByRole('group', { name: 'EQ controls' });
            const parts = Array.from(controls.children);

            expect(parts.map((part) => part.getAttribute('aria-label') ?? part.getAttribute('aria-hidden'))).toEqual([
                'Low',
                'true',
                'Mid',
                'true',
                'High',
            ]);
            expect(controls).toHaveClass(
                'grid-cols-1',
                'gap-x-[18px]',
                'gap-y-3.5',
                '@min-[40rem]/inspector:grid-cols-[minmax(0,1fr)_2px_minmax(0,1fr)_2px_minmax(0,1fr)]'
            );
            for (const groove of [parts[1], parts[3]]) {
                expect(groove).toHaveClass('daw-groove-x', '@min-[40rem]/inspector:daw-groove-y');
            }
            for (const band of ['Low', 'Mid', 'High']) {
                expect(within(controls).getByRole('heading', { level: 3, name: band })).toBeInTheDocument();
            }
        });

        it('hands the curve to the names, which stand over flat bands and under a band at the top', () => {
            vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(400);
            vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(180);
            renderSection({ eqLowGain: 24, eqLowQ: 0.1 });
            fireEvent.click(chainKey('EQ'));
            const display = document.querySelector<HTMLElement>('[data-effect-display]')!;
            const top = (band: string): number => Number.parseFloat(within(display).getByText(band).style.top);

            // Of a 180px plot the flat dots stand at 90, the raised one at 0. A name is 14px high.
            expect(top('Low')).toBeGreaterThanOrEqual(4);
            expect(top('High')).toBeLessThanOrEqual(90 - 4 - 14);
        });

        it('stands a flat band’s name under its point where a neighbour lifts the curve over it', () => {
            vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(400);
            vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(180);
            // A broad 6 dB low bell is still about 5 dB up at the mid band's 2 kHz, where its name would stand.
            renderSection({ eqLowFreq: 500, eqLowGain: 6, eqLowQ: 0.1, eqMidFreq: 2000 });
            fireEvent.click(chainKey('EQ'));
            const display = document.querySelector<HTMLElement>('[data-effect-display]')!;

            expect(Number.parseFloat(within(display).getByText('Mid').style.top)).toBeGreaterThanOrEqual(94);
        });

        it('patches the display’s ground behind only a name that stands on the curve', () => {
            // The smallest plot, where with all three bands raised the High name finds no clear place.
            vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(280);
            vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(72);
            renderSection({ eqLowGain: 24, eqMidGain: 24, eqHighGain: 24 });
            fireEvent.click(chainKey('EQ'));
            const display = document.querySelector<HTMLElement>('[data-effect-display]')!;
            const name = (band: string): HTMLElement => within(display).getByText(band);

            expect(name('High')).toHaveClass(
                'inline-block',
                'p-0.5',
                '-my-0.5',
                'bg-screen',
                'forced-colors:bg-[Canvas]'
            );
            expect(name('High').parentElement!.parentElement).toHaveClass('pointer-events-none');
            expect(name('Low')).not.toHaveClass('bg-screen');
            expect(name('Mid')).not.toHaveClass('bg-screen');
        });

        it('moves the handles’ names when the picture changes size', () => {
            const callbacks: ResizeObserverCallback[] = [];
            // As in a browser, an observer hears of a resize only once it observes something.
            class MockResizeObserver {
                private readonly callback: ResizeObserverCallback;
                constructor(callback: ResizeObserverCallback) {
                    this.callback = callback;
                }
                observe(): void {
                    callbacks.push(this.callback);
                }
                unobserve(): void {}
                disconnect(): void {}
            }
            vi.stubGlobal('ResizeObserver', MockResizeObserver);
            const width = vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(400);
            vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(180);
            renderSection();
            fireEvent.click(chainKey('EQ'));
            const midName = (): number =>
                Number.parseFloat(
                    within(document.querySelector<HTMLElement>('[data-effect-display]')!).getByText('Mid').style.left
                );
            // The 28px name stands centred over the 1 kHz dot, a share of the width along the 20 Hz to 20 kHz
            // axis. The DOM keeps a length to six figures.
            const placed = (pixels: number): number =>
                Number(((Math.log(1000 / 20) / Math.log(20_000 / 20)) * pixels - 14).toPrecision(6));
            expect(midName()).toBe(placed(400));

            width.mockReturnValue(800);
            act(() => {
                for (const callback of callbacks) {
                    callback([], {} as ResizeObserver);
                }
            });

            expect(midName()).toBe(placed(800));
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
