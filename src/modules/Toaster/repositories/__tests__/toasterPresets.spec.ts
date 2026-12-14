import { describe, it, expect } from 'vitest';

import { type PadState, createDefaultKit } from '../../models/ToasterKit';
import { fromToasterKitState } from '../../models/ToasterKitState';
import { createDefaultToasterDeviceState } from '../../useCases/createDefaultToasterDeviceState';
import { TOASTER_PRESETS } from '../toasterPresets';

// Preset ids are the wire-format key used to look up a kit (getToasterPresetKit)
// and to render the preset picker (getToasterPresetSummaries). Pinning the full
// list here means a rename shows up as a diff instead of silently breaking any
// saved reference to an old id.
const EXPECTED_PRESET_IDS = [
    'init',
    '808-classic',
    '909-punchy',
    'trap-heavy',
    'lofi-crust',
    'minimal-techno',
    'dnb-roller',
    'house-classic',
    'industrial',
    'ambient-perc',
    'reggaeton',
    'acoustic-bread',
    'world-perc',
    'edm-festival',
    'jazz-brush',
    'sp1200-crunch',
    'cinematic-perc',
    'garage-2step',
    'afrobeat',
    'fm-metallic',
    'glitch-bread',
    'latin-bread',
];

describe('TOASTER_PRESETS', () => {
    it('exposes exactly the expected preset ids, in order', () => {
        expect(TOASTER_PRESETS.map((preset) => preset.id)).toEqual(EXPECTED_PRESET_IDS);
    });

    it('never repeats a preset id', () => {
        const ids = TOASTER_PRESETS.map((preset) => preset.id);
        expect(new Set(ids).size).toBe(ids.length);
    });

    it('tags every preset with the shared "toaster" tag first', () => {
        for (const preset of TOASTER_PRESETS) {
            expect(preset.tags[0]).toBe('toaster');
            expect(preset.tags.length).toBeGreaterThan(1);
        }
    });

    it('uses each factory preset’s name and enables its authored voicing options', () => {
        for (const preset of TOASTER_PRESETS) {
            expect(preset.kit.name).toBe(preset.name);
            expect(preset.kit.circuitCrunch, preset.id).toBe(true);
            expect(preset.kit.percussionShaping, preset.id).toBe(true);
            expect(preset.kit.voiceCalibration, preset.id).toBe('balanced');
        }
    });

    it('gives every kit exactly 16 pads addressed by their array index', () => {
        for (const preset of TOASTER_PRESETS) {
            expect(preset.kit.pads).toHaveLength(16);
            expect(preset.kit.pads.map((pad) => [pad.id, pad.midiNote])).toEqual(
                Array.from({ length: 16 }, (_, index) => [index, 36 + index])
            );
        }
    });

    it('leaves non-overridden kit fields at their createDefaultKit() baseline', () => {
        const baseline = createDefaultKit();
        for (const preset of TOASTER_PRESETS) {
            expect(preset.kit.version).toBe(baseline.version);
            expect(preset.kit.activePatternId).toBe(baseline.activePatternId);
            expect(preset.kit.patterns).toEqual(baseline.patterns);
        }
    });

    it('shares the new device percussion pair with Blank Flour and preserves the legacy fallback', () => {
        const initPreset = TOASTER_PRESETS.find((preset) => preset.id === 'init');
        const legacyKit = createDefaultKit();
        const crash = legacyKit.pads[9]!;
        const ride = legacyKit.pads[10]!;
        const shaker = legacyKit.pads[13]!;

        expect(initPreset).toBeDefined();
        expect(legacyKit).not.toHaveProperty('circuitCrunch');
        expect(legacyKit).not.toHaveProperty('modalVoicing');
        expect(legacyKit).not.toHaveProperty('voiceCalibration');
        expect(legacyKit).not.toHaveProperty('percussionShaping');
        expect(legacyKit.pads.every((pad) => !Object.hasOwn(pad.engineParams, 'resonator_tuning'))).toBe(true);
        expect(legacyKit.pads.every((pad) => !Object.hasOwn(pad.engineParams, 'cymbal_articulation'))).toBe(true);
        expect(shaker.engineParams.hand_percussion_articulation).toBeUndefined();

        const pads = legacyKit.pads.map<PadState>((pad) => ({
            ...pad,
            engineParams: { ...pad.engineParams, resonator_tuning: 1 },
        }));
        for (const [index, volume] of [0.475, 0.641, 0.514, 0.514, 0.589, 0.641].entries()) {
            pads[index] = { ...pads[index]!, volume };
        }
        pads[9] = { ...crash, engineParams: { ...crash.engineParams, resonator_tuning: 1, cymbal_articulation: 2 } };
        pads[10] = { ...ride, engineParams: { ...ride.engineParams, resonator_tuning: 1, cymbal_articulation: 1 } };
        const authoredKit = fromToasterKitState(createDefaultToasterDeviceState());
        expect(authoredKit.percussionShaping).toBe(true);
        const authoredPair = authoredKit.pads.slice(14);
        expect(authoredPair).toMatchObject([
            { id: 14, midiNote: 50, name: 'FM Block', engineType: 'fm-perc' },
            { id: 15, midiNote: 51, name: 'FM Bell', engineType: 'fm-perc' },
        ]);
        expect(legacyKit.pads.slice(14)).toMatchObject([
            { id: 14, midiNote: 50, name: 'Perc 1', engineType: 'perc-generic' },
            { id: 15, midiNote: 51, name: 'Perc 2', engineType: 'perc-generic' },
        ]);
        pads[13] = {
            ...shaker,
            engineParams: { ...shaker.engineParams, resonator_tuning: 1, hand_percussion_articulation: 4 },
        };
        for (const index of [14, 15]) {
            pads[index] = { ...pads[index]!, volume: 0.4 };
        }
        expect(initPreset?.kit).toEqual({
            ...legacyKit,
            name: 'Blank Flour',
            circuitCrunch: true,
            modalVoicing: 'named',
            voiceCalibration: 'balanced',
            percussionShaping: true,
            pads: [...pads.slice(0, 14), ...authoredPair],
        });
    });

    it('applies the measured factory-only tail factors while preserving pair balance', () => {
        const levels: Record<string, readonly [number, number]> = {
            init: [0.12, 0.208],
            '808-classic': [0.16, 0.26],
            '909-punchy': [0.215, 0.41],
            'trap-heavy': [0.32, 0.52],
            'lofi-crust': [0.25, 0.33],
            'minimal-techno': [0.43, 0.82],
            'dnb-roller': [0.43, 0.33],
            'house-classic': [0.43, 0.82],
            industrial: [0.52, 0.76],
            'ambient-perc': [0.24, 0.37],
            reggaeton: [0.16, 0.26],
            'acoustic-bread': [0.25, 0.33],
            'world-perc': [0.1, 0.11],
            'edm-festival': [0.43, 0.82],
            'jazz-brush': [0.24, 0.37],
            'sp1200-crunch': [0.25, 0.33],
            'cinematic-perc': [0.0425, 0.185],
            'garage-2step': [0.43, 0.82],
            afrobeat: [0.135, 0.24],
            'fm-metallic': [0.52, 1],
            'glitch-bread': [0.26, 0.49],
            'latin-bread': [0.135, 0.24],
        };
        for (const { id, kit } of TOASTER_PRESETS) {
            const expected = levels[id]!;
            expect(kit.pads[14]!.volume, id).toBeCloseTo(expected[0], 10);
            expect(kit.pads[15]!.volume, id).toBeCloseTo(expected[1], 10);
        }
        expect(TOASTER_PRESETS.find(({ id }) => id === 'house-classic')!.kit.masterGain).toBe(1);
    });

    it('opts in named hand percussion on both custom and inherited pads without changing aliases', () => {
        const namedArticulations = new Map([
            ['Guiro', 1],
            ['Shekere', 2],
            ['Cabasa', 3],
            ['Shaker', 4],
        ]);
        const authoredPads: PadState[] = [];
        for (const { kit } of TOASTER_PRESETS) {
            for (const pad of kit.pads) {
                const expected = namedArticulations.get(pad.name);
                expect(pad.engineParams.hand_percussion_articulation, `${kit.name} / ${pad.name}`).toBe(expected);
                if (expected !== undefined) {
                    authoredPads.push(pad);
                }
            }
        }
        for (const pad of authoredPads) {
            expect(pad.engineType).toBe('shaker');
        }
        expect(new Set(authoredPads.map((pad) => pad.name))).toEqual(new Set(namedArticulations.keys()));
        const latin = TOASTER_PRESETS.find((preset) => preset.id === 'latin-bread');
        expect(latin?.kit.pads[13]).toMatchObject({
            id: 13,
            midiNote: 49,
            name: 'Shaker',
            engineType: 'shaker',
            engineParams: { hand_percussion_articulation: 4 },
        });
    });

    it.each([
        ['trap-heavy', 0.74],
        ['dnb-roller', 0.72],
    ])('keeps the %s Kick at its authored level of %s', (id, volume) => {
        const preset = TOASTER_PRESETS.find((candidate) => candidate.id === id);
        expect(preset?.kit.pads[0]).toMatchObject({ engineType: 'kick-808', volume });
    });

    it('does not attach generic-kick controls to circuit-model kick presets', () => {
        const classic = TOASTER_PRESETS.find((preset) => preset.id === '808-classic');
        const punchy = TOASTER_PRESETS.find((preset) => preset.id === '909-punchy');

        expect(classic?.kit.pads[0]?.engineParams).toEqual({ resonator_tuning: 1 });
        expect(punchy?.kit.pads[0]?.engineParams).toEqual({ resonator_tuning: 1 });
        expect(punchy?.kit.pads.slice(6, 9).map((pad) => pad.engineType)).toEqual(['tom', 'tom', 'tom']);
    });

    it('loads the 808 toms, maracas and two congas on their named factory pads', () => {
        const classic = TOASTER_PRESETS.find((preset) => preset.id === '808-classic');
        const pads = classic?.kit.pads;

        expect(pads?.slice(6, 9).map(({ engineType }) => engineType)).toEqual([
            'tom-808-low',
            'tom-808-mid',
            'tom-808-high',
        ]);
        expect(pads?.slice(11, 14).map(({ engineType }) => engineType)).toEqual([
            'maracas',
            'conga-808-low',
            'conga-808-high',
        ]);
        expect(pads?.slice(14, 16)).toMatchObject([
            { id: 14, midiNote: 50, name: 'Low FM Block', engineType: 'fm-perc' },
            { id: 15, midiNote: 51, name: 'FM Ping', engineType: 'fm-perc' },
        ]);
    });

    it('uses the 909 models and gives each Rye 909 hat an explicit articulation in choke group 1', () => {
        const rye = TOASTER_PRESETS.find((preset) => preset.id === '909-punchy');

        expect(rye?.kit.pads.slice(2, 5)).toMatchObject([
            { id: 2, name: 'CH', engineType: 'hihat-909', engineParams: { open: 0, cymbal_source: 1 }, chokeGroup: 1 },
            { id: 3, name: 'OH', engineType: 'hihat-909', engineParams: { open: 1, cymbal_source: 1 }, chokeGroup: 1 },
            { id: 4, name: 'Clap', engineType: 'clap-909', engineParams: {} },
        ]);
    });

    it('stores the audible FM voicing controls on metallic pads', () => {
        const metallic = TOASTER_PRESETS.find((preset) => preset.id === 'fm-metallic');

        expect(metallic?.kit.pads[0]).toMatchObject({ name: 'FM Kick', engineType: 'fm-kick', tune: 0 });
        expect(metallic?.kit.pads[1]?.engineParams).toEqual({
            mod_ratio: 2.3,
            mod_amount: 3,
            feedback: 0.2,
            resonator_tuning: 1,
        });
    });

    it('marks 808 tuning on all authored pads after factory overrides', () => {
        for (const preset of TOASTER_PRESETS) {
            expect(preset.kit.pads.map((pad) => pad.engineParams.resonator_tuning)).toEqual(Array(16).fill(1));
        }
    });

    it('overrides only the kit-level fields a preset specifies, keeping the rest at baseline', () => {
        const baseline = createDefaultKit();
        const lofi = TOASTER_PRESETS.find((preset) => preset.id === 'lofi-crust');

        expect(lofi?.kit.reverbMix).toBe(0.25);
        expect(lofi?.kit.swing).toBe(0.3);
        expect(lofi?.kit.delayMix).toBe(baseline.delayMix);
    });

    it('keeps Crusty Lo-Fi less processed than SP-Twelve Crust', () => {
        const lofi = TOASTER_PRESETS.find((preset) => preset.id === 'lofi-crust')!.kit;
        const sp = TOASTER_PRESETS.find((preset) => preset.id === 'sp1200-crunch')!.kit;

        expect(lofi.lofiMix).toBeGreaterThan(0);
        expect(lofi.lofiMix).toBeLessThan(sp.lofiMix);
        expect(lofi.lofiBits).toBeGreaterThan(sp.lofiBits);
        expect(lofi.lofiRate).toBeGreaterThan(sp.lofiRate);
    });
});
