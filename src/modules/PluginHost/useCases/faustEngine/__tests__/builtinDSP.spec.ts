import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type FaustModule } from '../../../models/FaustEngineTypes';
import * as subject from '../builtinDSP';
import compressor1176Dsp from '../dsp/1176-compressor.dsp?raw';
import acidBass303Dsp from '../dsp/acid-bass-303.dsp?raw';
import brickWallLimiterDsp from '../dsp/brick-wall-limiter.dsp?raw';
import deEsserDsp from '../dsp/de-esser.dsp?raw';
import fmSynthDsp from '../dsp/fm-synth.dsp?raw';
import gainUtilityDsp from '../dsp/gain-utility.dsp?raw';
import hammondB3Dsp from '../dsp/hammond-b3.dsp?raw';
import lufsMeterDsp from '../dsp/lufs-meter.dsp?raw';
import minimoogLeadDsp from '../dsp/minimoog-lead.dsp?raw';
import multibandCompressorDsp from '../dsp/multiband-compressor.dsp?raw';
import noiseGateDsp from '../dsp/noise-gate.dsp?raw';
import proParametricEqDsp from '../dsp/pro-parametric-eq.dsp?raw';
import rhodesDsp from '../dsp/rhodes.dsp?raw';
import springReverbDsp from '../dsp/spring-reverb.dsp?raw';
import stereoWidenerDsp from '../dsp/stereo-widener.dsp?raw';
import supersawUnisonDsp from '../dsp/supersaw-unison.dsp?raw';
import tapeDelayDsp from '../dsp/tape-delay.dsp?raw';
import zitaRev1Dsp from '../dsp/zita-rev1.dsp?raw';
import { faustEngineState } from '../faustEngineState';
import { HAMMOND_B3_DRAWBAR_FOOTAGES } from '../hammondB3DrawbarFootages';

type ExpectedModuleSpec = {
    id: string;
    isInstrument: boolean;
    polyEffectMode: 'auto' | 'none';
    paramCount: number;
    dspCode: string;
};

const EXPECTED_MODULES: readonly ExpectedModuleSpec[] = [
    {
        id: 'faust-supersaw-unison',
        isInstrument: true,
        polyEffectMode: 'none',
        paramCount: 13,
        dspCode: supersawUnisonDsp,
    },
    {
        id: 'faust-zita-rev1-reverb',
        isInstrument: false,
        polyEffectMode: 'auto',
        paramCount: 3,
        dspCode: zitaRev1Dsp,
    },
    {
        id: 'faust-1176-compressor',
        isInstrument: false,
        polyEffectMode: 'auto',
        paramCount: 4,
        dspCode: compressor1176Dsp,
    },
    {
        id: 'faust-multiband-compressor',
        isInstrument: false,
        polyEffectMode: 'auto',
        paramCount: 5,
        dspCode: multibandCompressorDsp,
    },
    {
        id: 'faust-pro-parametric-eq',
        isInstrument: false,
        polyEffectMode: 'auto',
        paramCount: 7,
        dspCode: proParametricEqDsp,
    },
    {
        id: 'faust-tape-delay',
        isInstrument: false,
        polyEffectMode: 'auto',
        paramCount: 4,
        dspCode: tapeDelayDsp,
    },
    {
        id: 'faust-brick-wall-limiter',
        isInstrument: false,
        polyEffectMode: 'auto',
        paramCount: 3,
        dspCode: brickWallLimiterDsp,
    },
    {
        id: 'faust-spring-reverb',
        isInstrument: false,
        polyEffectMode: 'auto',
        paramCount: 3,
        dspCode: springReverbDsp,
    },
    {
        id: 'faust-fm-synth',
        isInstrument: true,
        polyEffectMode: 'none',
        paramCount: 28,
        dspCode: fmSynthDsp,
    },
    {
        id: 'faust-rhodes',
        isInstrument: true,
        polyEffectMode: 'none',
        paramCount: 6,
        dspCode: rhodesDsp,
    },
    {
        id: 'faust-noise-gate',
        isInstrument: false,
        polyEffectMode: 'auto',
        paramCount: 4,
        dspCode: noiseGateDsp,
    },
    {
        id: 'faust-gain-utility',
        isInstrument: false,
        polyEffectMode: 'auto',
        paramCount: 3,
        dspCode: gainUtilityDsp,
    },
    {
        id: 'faust-hammond-b3',
        isInstrument: true,
        polyEffectMode: 'none',
        paramCount: 15,
        dspCode: hammondB3Dsp,
    },
    {
        id: 'faust-minimoog-lead',
        isInstrument: true,
        polyEffectMode: 'none',
        paramCount: 15,
        dspCode: minimoogLeadDsp,
    },
    {
        id: 'faust-acid-bass-303',
        isInstrument: true,
        polyEffectMode: 'none',
        paramCount: 11,
        dspCode: acidBass303Dsp,
    },
    {
        id: 'faust-lufs-meter',
        isInstrument: false,
        polyEffectMode: 'auto',
        paramCount: 2,
        dspCode: lufsMeterDsp,
    },
    {
        id: 'faust-stereo-widener',
        isInstrument: false,
        polyEffectMode: 'auto',
        paramCount: 3,
        dspCode: stereoWidenerDsp,
    },
    {
        id: 'faust-de-esser',
        isInstrument: false,
        polyEffectMode: 'auto',
        paramCount: 6,
        dspCode: deEsserDsp,
    },
];

describe('builtinDSP', () => {
    let savedModules: [string, FaustModule][] = [];

    beforeEach(() => {
        savedModules = Array.from(faustEngineState.modules.entries());
        faustEngineState.modules.clear();
    });

    afterEach(() => {
        faustEngineState.modules.clear();
        for (const [id, module] of savedModules) {
            faustEngineState.modules.set(id, module);
        }
    });

    it('should export registerBuiltinFaustDSP', () => {
        expect(subject.registerBuiltinFaustDSP).toBeDefined();
        const time = typeof subject.registerBuiltinFaustDSP;
        expect(time === 'function' || time === 'object').toBe(true);
    });

    it('registers the exact 18 built-in Faust modules with expected metadata and parameter counts', () => {
        subject.registerBuiltinFaustDSP();

        const expectedIds = EXPECTED_MODULES.map((spec) => spec.id).sort();
        const actualIds = Array.from(faustEngineState.modules.keys()).sort();
        expect(actualIds).toEqual(expectedIds);

        for (const spec of EXPECTED_MODULES) {
            const module = faustEngineState.modules.get(spec.id);
            expect(module).toBeDefined();
            expect(module?.isInstrument).toBe(spec.isInstrument);
            expect(module?.polyEffectMode).toBe(spec.polyEffectMode);
            expect(module?.dspCode).toBe(spec.dspCode);
            expect(module?.paramDescriptors).toHaveLength(spec.paramCount);
        }
    });

    it('includes note-level controls on FM Synth and shared footage labels on Hammond B3', () => {
        subject.registerBuiltinFaustDSP();

        const fmSynth = faustEngineState.modules.get('faust-fm-synth');
        const fmAddresses = fmSynth?.paramDescriptors.map((param) => param.address) ?? [];
        expect(fmAddresses).toContain('/fm_synth/freq');
        expect(fmAddresses).toContain('/fm_synth/gate');

        const hammondB3 = faustEngineState.modules.get('faust-hammond-b3');
        const drawbarParams =
            hammondB3?.paramDescriptors.filter((param) => param.address.startsWith('/Hammond_B3/drawbar_')) ?? [];
        expect(drawbarParams.map((param) => [param.address, param.label])).toEqual([
            ['/Hammond_B3/drawbar_16', HAMMOND_B3_DRAWBAR_FOOTAGES.drawbar_16],
            ['/Hammond_B3/drawbar_8', HAMMOND_B3_DRAWBAR_FOOTAGES.drawbar_8],
            ['/Hammond_B3/drawbar_513', HAMMOND_B3_DRAWBAR_FOOTAGES.drawbar_513],
            ['/Hammond_B3/drawbar_4', HAMMOND_B3_DRAWBAR_FOOTAGES.drawbar_4],
            ['/Hammond_B3/drawbar_223', HAMMOND_B3_DRAWBAR_FOOTAGES.drawbar_223],
            ['/Hammond_B3/drawbar_2', HAMMOND_B3_DRAWBAR_FOOTAGES.drawbar_2],
            ['/Hammond_B3/drawbar_135', HAMMOND_B3_DRAWBAR_FOOTAGES.drawbar_135],
            ['/Hammond_B3/drawbar_113', HAMMOND_B3_DRAWBAR_FOOTAGES.drawbar_113],
            ['/Hammond_B3/drawbar_1', HAMMOND_B3_DRAWBAR_FOOTAGES.drawbar_1],
        ]);
    });

    it('preserves registered defaults for Noise Gate threshold and Spring Reverb mix', () => {
        subject.registerBuiltinFaustDSP();

        const noiseGate = faustEngineState.modules.get('faust-noise-gate');
        const threshold = noiseGate?.paramDescriptors.find((param) => param.address === '/Noise_Gate/threshold');
        expect(threshold?.defaultValue).toBe(-60);

        const springReverb = faustEngineState.modules.get('faust-spring-reverb');
        const mix = springReverb?.paramDescriptors.find((param) => param.address === '/spring/mix');
        expect(mix?.defaultValue).toBe(0.25);
    });
});
