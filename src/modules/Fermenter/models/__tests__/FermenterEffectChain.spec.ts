import { describe, expect, it } from 'vitest';

import {
    FERMENTER_EFFECTS,
    fermenterEffectState,
    type FermenterEffect,
    type FermenterEffectValues,
} from '../FermenterEffectChain';
import { delayPulses, distortionOutput, phaserLevelDb } from '../FermenterEffectResponse';
import { DEFAULT_PATCH } from '../FermenterPatch';

const state = (effect: FermenterEffect, overrides: Partial<FermenterEffectValues>) =>
    fermenterEffectState(effect, { ...DEFAULT_PATCH, ...overrides });

describe('the Fermenter effect chain', () => {
    it('stands in the engine’s order', () => {
        expect(FERMENTER_EFFECTS).toEqual([
            'voice',
            'distortion',
            'compressor',
            'reverb',
            'delay',
            'chorus',
            'phaser',
            'eq',
            'output',
        ]);
    });

    it.each([
        ['voice', 'voiceDrive', 'On'],
        ['distortion', 'distMix', '0%'],
        ['compressor', 'compMix', '0%'],
        ['reverb', 'reverbMix', '0%'],
        ['delay', 'delayMix', '0%'],
        ['chorus', 'chorusMix', '0%'],
        ['phaser', 'phaserMix', '0%'],
    ] as const)('%s is off at the engine’s threshold and on just above it', (effect, key, label) => {
        expect(state(effect, { [key]: 0.001 })).toEqual({ label: 'Off', on: false });
        expect(state(effect, { [key]: 0.0011 })).toEqual({ label, on: true });
    });

    it('reads a mix in whole percent', () => {
        expect(state('reverb', { reverbMix: 0.2 })).toEqual({ label: '20%', on: true });
    });

    it('turns the EQ on when any band’s gain passes 0.1 dB either way', () => {
        const flat = { eqLowGain: 0.1, eqMidGain: -0.1, eqHighGain: 0 };

        expect(state('eq', flat)).toEqual({ label: 'Off', on: false });
        for (const key of ['eqLowGain', 'eqMidGain', 'eqHighGain'] as const) {
            expect(state('eq', { ...flat, [key]: -0.2 })).toEqual({ label: 'On', on: true });
        }
    });

    it('reads the output as its master level', () => {
        expect(state('output', { masterGain: 0.84 })).toEqual({ label: '84%', on: true });
    });

    it('leaves the signal as it was where the engine skips the effect', () => {
        const off = { ...DEFAULT_PATCH, distDrive: 8, distMix: 0.001, delayMix: 0, phaserMix: 0 };

        expect(distortionOutput(0.5, off)).toBe(0.5);
        expect(delayPulses(off, 2000)).toEqual([{ ms: 0, level: 1 }]);
        expect(phaserLevelDb(1000, off)).toBe(0);
    });
});
