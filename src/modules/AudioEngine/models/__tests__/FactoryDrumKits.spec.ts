import { describe, expect, it } from 'vitest';

import { MAX_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';
import { midiNoteToFrequency, STANDARD_A4_HZ } from '#/utils/pitch';

import { FACTORY_KITS, getDrumKitById, getDrumKitByIndex } from '../FactoryDrumKits';

describe('FactoryDrumKits', () => {
    it('exports 6 factory kits', () => {
        expect(FACTORY_KITS).toHaveLength(6);
    });

    it('each kit has a unique id and non-empty name', () => {
        const ids = new Set<string>();
        for (const kit of FACTORY_KITS) {
            expect(kit.id).toBeTruthy();
            expect(kit.name).toBeTruthy();
            expect(ids.has(kit.id)).toBe(false);
            ids.add(kit.id);
        }
    });

    it('each kit has at least one voice', () => {
        for (const kit of FACTORY_KITS) {
            expect(kit.voices.length).toBeGreaterThan(0);
        }
    });

    it('each voice has a name and pitch range', () => {
        for (const kit of FACTORY_KITS) {
            for (const voice of kit.voices) {
                expect(voice.name).toBeTruthy();
                expect(voice.pitchRange).toHaveLength(2);
                expect(voice.pitchRange[0]).toBeLessThanOrEqual(voice.pitchRange[1]);
            }
        }
    });

    it('includes well-known kit ids', () => {
        const ids = FACTORY_KITS.map((k) => k.id);
        expect(ids).toContain('factory-808');
    });
});

describe('getDrumKitById', () => {
    it('returns the kit for a valid id', () => {
        const kit = getDrumKitById('factory-808');
        expect(kit).not.toBeNull();
        expect(kit?.id).toBe('factory-808');
    });

    it('returns null for an unknown id', () => {
        expect(getDrumKitById('nonexistent')).toBeNull();
    });
});

describe('getDrumKitByIndex', () => {
    it('returns the kit at the given index', () => {
        const kit = getDrumKitByIndex(0);
        expect(kit).not.toBeNull();
        expect(kit?.id).toBe(FACTORY_KITS[0]?.id);
    });

    it('returns the last kit at the last valid index', () => {
        const lastIndex = FACTORY_KITS.length - 1;
        const kit = getDrumKitByIndex(lastIndex);
        expect(kit).not.toBeNull();
        expect(kit?.id).toBe(FACTORY_KITS[lastIndex]?.id);
    });

    it('returns null for an out-of-bounds index', () => {
        expect(getDrumKitByIndex(99)).toBeNull();
        expect(getDrumKitByIndex(-1)).toBeNull();
    });
});

describe('Electronic kit hats', () => {
    const electronic = getDrumKitById('factory-electronic');

    function voiceAt(pitch: number) {
        return electronic?.voices.find((voice) => pitch >= voice.pitchRange[0] && pitch <= voice.pitchRange[1]);
    }

    it.each([
        ['Closed HH', 42],
        ['Open HH', 46],
    ])('%s has a detuned metallic/noise source above the pad pitch', (_name, pitch) => {
        const hat = voiceAt(pitch);
        expect(hat).toBeDefined();
        const params = hat!.params;

        // The pad note is the oscillator pitch (MIDI 42 = 92.5 Hz), so the hat has to
        // detune its square pair well above that before the filter shapes it.
        const fundamental = midiNoteToFrequency(pitch) * 2 ** (params.detune / 1200);
        expect(fundamental).toBeGreaterThan(500);
        expect(params.osc2Mix).toBeGreaterThan(0);
        expect(params.osc2Waveform).toBe('square');
        expect(params.osc2Detune).not.toBe(0);
        expect(params.noiseLevel).toBeGreaterThan(0);

        // A high-pass near the 808 hat's 7 kHz keeps the sizzle and drops the low end.
        expect(params.filterType).toBe('highpass');
        const cutoff =
            Math.min(params.filterCutoff, MAX_AUDIBLE_FREQ_HZ) * Math.sqrt(midiNoteToFrequency(pitch) / STANDARD_A4_HZ);
        expect(cutoff).toBeGreaterThan(5000);
        expect(params.filterResonance).toBeLessThanOrEqual(2);
    });

    it('keeps Closed HH short and Open HH longer', () => {
        const closed = voiceAt(42);
        const open = voiceAt(46);
        expect(closed?.params.decay).toBeLessThanOrEqual(0.05);
        expect(open?.params.decay).toBeGreaterThan(closed!.params.decay);
        expect(open?.params.decay).toBeLessThanOrEqual(0.15);
    });
});
