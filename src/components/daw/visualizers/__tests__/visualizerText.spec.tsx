import { type ReactElement } from 'react';

import { render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { ADSREnvelope } from '../ADSREnvelope';
import { CompressorCurve } from '../CompressorCurve';
import { DelayTaps } from '../DelayTaps';
import { DistortionCurve } from '../DistortionCurve';
import { EQCurve } from '../EQCurve';
import { FilterResponse } from '../FilterResponse';
import { OscillatorWaveform } from '../OscillatorWaveform';
import { ReverbDecay } from '../ReverbDecay';

type GetContext2d = (contextId: '2d', options?: CanvasRenderingContext2DSettings) => CanvasRenderingContext2D | null;

const SANS = '500 11px sans-serif';
const MONO = '500 11px monospace';

const change = vi.fn();

const EQ_BANDS = {
    lowGain: 3,
    lowFreq: 100,
    lowQ: 1,
    midGain: 0,
    midFreq: 1000,
    midQ: 1,
    highGain: -3,
    highFreq: 8000,
    highQ: 1,
};

const DRAWINGS: { name: string; drawing: ReactElement; fonts: string[] }[] = [
    {
        name: 'ADSREnvelope',
        drawing: <ADSREnvelope attack={0.1} decay={0.2} sustain={0.5} release={0.3} onParamChange={change} />,
        fonts: [MONO, SANS],
    },
    {
        name: 'CompressorCurve',
        drawing: <CompressorCurve threshold={-20} ratio={4} knee={6} makeup={0} onParamChange={change} />,
        fonts: [MONO, SANS],
    },
    {
        name: 'DelayTaps',
        drawing: <DelayTaps time={250} feedback={0.5} mix={0.5} onParamChange={change} />,
        fonts: [MONO, SANS],
    },
    {
        name: 'DistortionCurve',
        drawing: <DistortionCurve drive={40} tone={2000} mix={1} onParamChange={change} />,
        fonts: [SANS],
    },
    { name: 'EQCurve', drawing: <EQCurve {...EQ_BANDS} onParamChange={change} />, fonts: [MONO, SANS] },
    {
        name: 'FilterResponse',
        drawing: <FilterResponse cutoff={1000} resonance={1} filterType={0} onParamChange={change} />,
        fonts: [MONO, SANS],
    },
    {
        name: 'OscillatorWaveform',
        drawing: <OscillatorWaveform waveform="sine" osc2Waveform="square" osc2Mix={0.5} />,
        fonts: [MONO, SANS],
    },
    { name: 'ReverbDecay', drawing: <ReverbDecay size={0.5} decay={1.2} damping={0.3} predelay={20} />, fonts: [MONO] },
];

describe('visualizerFont', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it.each(DRAWINGS)("writes $name's labels at 11px in the app's families", ({ drawing, fonts }) => {
        const ctx = document.createElement('canvas').getContext('2d')!;
        const used = new Set<string>();
        vi.spyOn(ctx, 'fillText').mockImplementation(() => {
            used.add(ctx.font);
        });
        const proto: { getContext: GetContext2d } = HTMLCanvasElement.prototype;
        vi.spyOn(proto, 'getContext').mockReturnValue(ctx);

        render(drawing);

        expect([...used].sort()).toEqual(fonts);
    });
});

const LIGHT_LABEL = '#4c4540';
const DARK_LABEL = '#c4bfb9';
/** The EQ's band letters take their band's colour. */
const BAND_LETTERS = new Set(['L', 'M', 'H']);
const ALWAYS_DARK = new Set(['CompressorCurve', 'DistortionCurve', 'OscillatorWaveform']);

describe('visualizer label colour', () => {
    let styleEl: HTMLStyleElement;

    beforeEach(() => {
        styleEl = document.createElement('style');
        styleEl.textContent = [
            `:root { --color-text-secondary: ${LIGHT_LABEL}; }`,
            `:root.dark { --color-text-secondary: ${DARK_LABEL}; }`,
            `[data-surface-theme='dark'] { --color-text-secondary: ${DARK_LABEL}; }`,
        ].join(' ');
        document.head.append(styleEl);
        resetResolvedTokenCache();
    });

    afterEach(() => {
        styleEl.remove();
        document.documentElement.classList.remove('dark');
        resetResolvedTokenCache();
        vi.restoreAllMocks();
    });

    const recordLabelColors = (): Set<string | CanvasGradient | CanvasPattern> => {
        const ctx = document.createElement('canvas').getContext('2d')!;
        const colors = new Set<string | CanvasGradient | CanvasPattern>();
        vi.spyOn(ctx, 'fillText').mockImplementation((text) => {
            if (!BAND_LETTERS.has(text)) {
                colors.add(ctx.fillStyle);
            }
        });
        const proto: { getContext: GetContext2d } = HTMLCanvasElement.prototype;
        vi.spyOn(proto, 'getContext').mockReturnValue(ctx);
        return colors;
    };

    it.each(DRAWINGS)("writes $name's labels in the one colour for its ground", ({ name, drawing }) => {
        const colors = recordLabelColors();

        render(drawing);

        const expected = ALWAYS_DARK.has(name) ? DARK_LABEL : LIGHT_LABEL;
        expect([...colors]).toEqual([expected]);
    });

    it('repaints the ADSR labels when the theme changes', async () => {
        const colors = recordLabelColors();
        render(<ADSREnvelope attack={0.1} decay={0.2} sustain={0.5} release={0.3} />);
        colors.clear();

        document.documentElement.classList.add('dark');

        await waitFor(() => {
            expect([...colors]).toEqual([DARK_LABEL]);
        });
    });
});
