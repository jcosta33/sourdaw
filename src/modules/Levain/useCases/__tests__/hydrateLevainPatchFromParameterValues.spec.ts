import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../getLevainProjectParameterId', () => ({
    getLevainProjectParameterId: vi.fn((name: string) => `levain.${name}`),
}));

import { createDefaultPatch } from '../../models/LevainPatch';
import { hydrateLevainPatchFromParameterValues } from '../hydrateLevainPatchFromParameterValues';

const DEFAULT_PATCH = createDefaultPatch();

beforeEach(() => {
    vi.clearAllMocks();
});

describe('hydrateLevainPatchFromParameterValues — fallback when no parameterValues', () => {
    it('returns patch unchanged when parameterValues is empty', () => {
        const result = hydrateLevainPatchFromParameterValues({ parameterValues: {}, patch: DEFAULT_PATCH });
        expect(result.masterGain).toBe(DEFAULT_PATCH.masterGain);
        expect(result.legato.enabled).toBe(DEFAULT_PATCH.legato.enabled);
        expect(result.humanize.amount).toBe(DEFAULT_PATCH.humanize.amount);
    });
});

describe('hydrateLevainPatchFromParameterValues — reads from parameterValues', () => {
    it('reads master_gain from parameterValues', () => {
        const result = hydrateLevainPatchFromParameterValues({
            parameterValues: { master_gain: 1.5 },
            patch: DEFAULT_PATCH,
        });
        expect(result.masterGain).toBe(1.5);
    });

    it('clamps master_gain to [0, 2]', () => {
        const result = hydrateLevainPatchFromParameterValues({
            parameterValues: { master_gain: 5 },
            patch: DEFAULT_PATCH,
        });
        expect(result.masterGain).toBe(2);
    });

    it('reads legato_slow_threshold_ms', () => {
        const result = hydrateLevainPatchFromParameterValues({
            parameterValues: { legato_slow_threshold_ms: 400 },
            patch: DEFAULT_PATCH,
        });
        expect(result.legato.slowThresholdMs).toBe(400);
    });

    it('reads humanize_amount', () => {
        const result = hydrateLevainPatchFromParameterValues({
            parameterValues: { humanize_amount: 0.7 },
            patch: DEFAULT_PATCH,
        });
        expect(result.humanize.amount).toBe(0.7);
    });

    it('reads expression_vibrato_rate_min and clamps to [2, 7]', () => {
        const result = hydrateLevainPatchFromParameterValues({
            parameterValues: { expression_vibrato_rate_min: 1 },
            patch: DEFAULT_PATCH,
        });
        expect(result.expression.vibratoRateMin).toBe(2);
    });

    it('ignores non-finite values', () => {
        const result = hydrateLevainPatchFromParameterValues({
            parameterValues: { master_gain: Number.NaN },
            patch: DEFAULT_PATCH,
        });
        expect(result.masterGain).toBe(DEFAULT_PATCH.masterGain);
    });
});

describe('hydrateLevainPatchFromParameterValues — boolean fields', () => {
    it('enables legato when value > 0.5', () => {
        const result = hydrateLevainPatchFromParameterValues({
            parameterValues: { legato_enabled: 1 },
            patch: { ...DEFAULT_PATCH, legato: { ...DEFAULT_PATCH.legato, enabled: false } },
        });
        expect(result.legato.enabled).toBe(true);
    });

    it('disables legato when value <= 0.5', () => {
        const result = hydrateLevainPatchFromParameterValues({
            parameterValues: { legato_enabled: 0 },
            patch: { ...DEFAULT_PATCH, legato: { ...DEFAULT_PATCH.legato, enabled: true } },
        });
        expect(result.legato.enabled).toBe(false);
    });
});

describe('hydrateLevainPatchFromParameterValues — micPositions', () => {
    it('reads mic_0_volume and mic_0_pan', () => {
        const result = hydrateLevainPatchFromParameterValues({
            parameterValues: { mic_0_volume: 0.9, mic_0_pan: -0.5 },
            patch: DEFAULT_PATCH,
        });
        expect(result.micPositions[0]!.volume).toBe(0.9);
        expect(result.micPositions[0]!.pan).toBe(-0.5);
    });

    it('enables/disables mic based on threshold', () => {
        const result = hydrateLevainPatchFromParameterValues({
            parameterValues: { mic_0_enabled: 0 },
            patch: DEFAULT_PATCH,
        });
        expect(result.micPositions[0]!.enabled).toBe(false);
    });
});

describe('hydrateLevainPatchFromParameterValues — vibrato rate min/max ordering', () => {
    it('swaps vibratoRateMin and vibratoRateMax if min > max', () => {
        const result = hydrateLevainPatchFromParameterValues({
            parameterValues: { expression_vibrato_rate_min: 7, expression_vibrato_rate_max: 3 },
            patch: DEFAULT_PATCH,
        });
        // After clamping: min=7 (clamped from original), max=3 → swapped: min=3, max=7
        expect(result.expression.vibratoRateMin).toBeLessThanOrEqual(result.expression.vibratoRateMax);
    });
});

describe('release trigger hydration', () => {
    it('reads legacy values and preserves absent settings', () => {
        const result = hydrateLevainPatchFromParameterValues({
            parameterValues: {
                release_triggers_enabled: 0,
                release_triggers_dynamic_scale: 0,
                release_triggers_duration_scale_max: 0.32,
            },
            patch: DEFAULT_PATCH,
        });
        expect(result.releaseTriggers).toEqual({ enabled: false, dynamicScale: false, durationScaleMax: 0.32 });
        expect(
            hydrateLevainPatchFromParameterValues({ parameterValues: {}, patch: DEFAULT_PATCH }).releaseTriggers
        ).toEqual(DEFAULT_PATCH.releaseTriggers);
    });
    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
        'preserves the default for invalid duration %s',
        (duration) => {
            const result = hydrateLevainPatchFromParameterValues({
                parameterValues: { release_triggers_duration_scale_max: duration },
                patch: DEFAULT_PATCH,
            });
            expect(result.releaseTriggers.durationScaleMax).toBe(DEFAULT_PATCH.releaseTriggers.durationScaleMax);
        }
    );
    it('preserves a large positive duration', () => {
        const result = hydrateLevainPatchFromParameterValues({
            parameterValues: { release_triggers_duration_scale_max: 1000 },
            patch: DEFAULT_PATCH,
        });
        expect(result.releaseTriggers.durationScaleMax).toBe(1000);
    });
});

describe('performance knob macro hydration', () => {
    it('hydrates all eight named macro positions from parameterValues', () => {
        const result = hydrateLevainPatchFromParameterValues({
            parameterValues: {
                macroDynamics: 0.2,
                macroExpression: 0.3,
                macroVibrato: 0.4,
                macroTightness: 0.9,
                macroSpace: 0.8,
                macroTone: 0.7,
                macroAttack: 0.6,
                macroRelease: 0.1,
            },
            patch: DEFAULT_PATCH,
        });
        expect(result.macros).toEqual([0.2, 0.3, 0.4, 0.9, 0.8, 0.7, 0.6, 0.1]);
    });

    it('clamps saved macro values to [0, 1] and ignores non-finite values', () => {
        const result = hydrateLevainPatchFromParameterValues({
            parameterValues: {
                macroDynamics: 1.5,
                macroExpression: -0.4,
                macroVibrato: Number.NaN,
                macroTone: Number.POSITIVE_INFINITY,
            },
            patch: DEFAULT_PATCH,
        });
        expect(result.macros[0]).toBe(1);
        expect(result.macros[1]).toBe(0);
        expect(result.macros[2]).toBe(DEFAULT_PATCH.macros[2]);
        expect(result.macros[5]).toBe(DEFAULT_PATCH.macros[5]);
    });

    it('keeps default macro values when macro keys are absent', () => {
        const result = hydrateLevainPatchFromParameterValues({
            parameterValues: { masterGain: 0.9 },
            patch: DEFAULT_PATCH,
        });
        expect(result.macros).toEqual(DEFAULT_PATCH.macros);
    });
});
