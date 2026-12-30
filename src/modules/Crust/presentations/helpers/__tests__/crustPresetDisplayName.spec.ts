import { describe, expect, it } from 'vitest';

import { type CrustPatch, DEFAULT_CRUST_PATCH } from '../../../models/CrustPatch';
import { CRUST_PRESETS } from '../../../useCases/crustPresets';
import { crustPresetDisplayName } from '../crustPresetDisplayName';

const fromInit = (changes: Partial<CrustPatch>): CrustPatch => ({ ...DEFAULT_CRUST_PATCH, ...changes });

describe('crustPresetDisplayName', () => {
    it.each(CRUST_PRESETS.map((preset) => [preset.name, preset.patch] as const))(
        'names %s while its settings are untouched',
        (name, patch) => {
            expect(crustPresetDisplayName(patch)).toBe(name);
        }
    );

    it('names Init while the settings are the defaults', () => {
        expect(crustPresetDisplayName(DEFAULT_CRUST_PATCH)).toBe('Init');
    });

    it.each<[string, Partial<CrustPatch>]>([
        ['input gain', { gain: DEFAULT_CRUST_PATCH.gain + 1 }],
        ['ceiling', { ceiling: -1 }],
        ['style', { style: 'loud' }],
        ['saturation mix', { satMix: DEFAULT_CRUST_PATCH.satMix + 1 }],
        ['band count', { multiBand: '3band' }],
        ['stereo mode', { stereoMode: 'ms' }],
        ['sidechain high-pass frequency', { scHpfFreq: DEFAULT_CRUST_PATCH.scHpfFreq + 1 }],
        ['dither', { dither: 'powr2' }],
        ['loudness target', { streamingPreset: 'youtube' }],
    ])('says Custom once the %s differs', (_setting, changes) => {
        expect(crustPresetDisplayName(fromInit(changes))).toBe('Custom');
    });

    it.each(CRUST_PRESETS.map((preset) => [preset.name, preset.patch] as const))(
        'says Custom once %s is edited',
        (_name, patch) => {
            expect(crustPresetDisplayName({ ...patch, satDrive: patch.satDrive + 1 })).toBe('Custom');
        }
    );

    it('keeps the name while only the listening switches differ', () => {
        expect(crustPresetDisplayName(fromInit({ deltaListen: true, unityGain: true }))).toBe('Init');
    });

    it('keeps the name when the bit depth differs with dither off', () => {
        expect(crustPresetDisplayName(fromInit({ dither: 'off', outputBitDepth: 32 }))).toBe('Init');
    });

    it('shows a name of the musician’s own unchanged', () => {
        expect(crustPresetDisplayName(fromInit({ name: 'My master', gain: 7 }))).toBe('My master');
    });
});
