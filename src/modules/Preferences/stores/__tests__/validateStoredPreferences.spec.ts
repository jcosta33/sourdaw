import { describe, it, expect, vi, beforeEach } from 'vitest';

import { logger } from '#/infra/logger/appLogger';

import {
    HOSTED_BACKEND_QUESTION_MAX_IDENTITIES,
    HOSTED_BACKEND_QUESTION_MAX_IDENTITY_LENGTH,
    PREFERENCES_SCHEMA_VERSION,
    defaultPreferences,
} from '../../models/Preferences';
import { validateStoredPreferences } from '../preferencesStore';

describe('validateStoredPreferences', () => {
    beforeEach(() => {
        // Rejected fields are logged via logger.warn; silence it so the test output
        // stays clean and the assertions stand on the returned value alone.
        vi.spyOn(logger, 'warn').mockImplementation(() => {});
    });

    it('replaces a corrupt enum field (theme: null) with its default', () => {
        const result = validateStoredPreferences({ ...defaultPreferences, theme: null });

        expect(result.theme).toBe(defaultPreferences.theme);
    });

    it('replaces an unknown audio latency profile with its default', () => {
        const result = validateStoredPreferences({ ...defaultPreferences, audioLatencyProfile: 'turbo' });

        expect(result.audioLatencyProfile).toBe(defaultPreferences.audioLatencyProfile);
    });

    it('preserves valid stored fields that differ from the defaults', () => {
        const result = validateStoredPreferences({
            ...defaultPreferences,
            theme: 'light',
            audioLatencyProfile: 'highCapacity',
            autoSave: false,
        });

        expect(result.theme).toBe('light');
        expect(result.audioLatencyProfile).toBe('highCapacity');
        expect(result.autoSave).toBe(false);
    });

    it('returns all defaults for non-object input', () => {
        expect(validateStoredPreferences(null)).toEqual(defaultPreferences);
        expect(validateStoredPreferences('not-an-object')).toEqual(defaultPreferences);
        expect(validateStoredPreferences(42)).toEqual(defaultPreferences);
    });

    it('returns a distinct copy that does not mutate defaultPreferences', () => {
        // Capture the canonical defaults before any mutation so we can prove they survive.
        const themeBefore = defaultPreferences.theme;
        const audioLatencyProfileBefore = defaultPreferences.audioLatencyProfile;

        const result = validateStoredPreferences({ ...defaultPreferences });

        // The returned object must not be the shared defaults reference, and writing
        // non-default values through it must not leak back into the canonical defaults.
        expect(result).not.toBe(defaultPreferences);
        result.theme = 'light';
        result.audioLatencyProfile = 'highCapacity';
        expect(defaultPreferences.theme).toBe(themeBefore);
        expect(defaultPreferences.audioLatencyProfile).toBe(audioLatencyProfileBefore);
    });
});

describe('validateStoredPreferences — per-field schema guards', () => {
    beforeEach(() => {
        vi.spyOn(logger, 'warn').mockImplementation(() => {});
    });

    it.each([0, 0.82, 1])('preserves valid Elastic transient sensitivity %s', (sensitivity) => {
        const result = validateStoredPreferences({ ...defaultPreferences, elasticTransientSensitivity: sensitivity });
        expect(result.elasticTransientSensitivity).toBe(sensitivity);
    });

    it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0.1, 1.1, '0.82', null])(
        'defaults invalid stored Elastic transient sensitivity %s without dropping other fields',
        (sensitivity) => {
            const result = validateStoredPreferences({
                ...defaultPreferences,
                theme: 'light',
                elasticTransientSensitivity: sensitivity,
            });
            expect(result.elasticTransientSensitivity).toBe(0.5);
            expect(result.theme).toBe('light');
        }
    );

    it('seeds missing sensitivity without changing an explicit schema-3 count-in choice', () => {
        const result = validateStoredPreferences({
            preferencesSchemaVersion: 3,
            recordCountIn: 1,
            theme: 'light',
        });
        expect(result.elasticTransientSensitivity).toBe(0.5);
        expect(result.recordCountIn).toBe(1);
        expect(result.theme).toBe('light');
    });

    it('replaces an out-of-range numeric-enum recordCountIn with its default', () => {
        const result = validateStoredPreferences({ ...defaultPreferences, recordCountIn: 3 });

        expect(result.recordCountIn).toBe(defaultPreferences.recordCountIn);
    });

    it('preserves a valid recordCountIn from its allowed set', () => {
        const result = validateStoredPreferences({ ...defaultPreferences, recordCountIn: 4 });

        expect(result.recordCountIn).toBe(4);
    });

    it.each([0.5, 2])('preserves the supported UI scale boundary %s', (uiScale) => {
        const result = validateStoredPreferences({ ...defaultPreferences, uiScale });

        expect(result.uiScale).toBe(uiScale);
    });

    it.each([0, -1, 2.01, 100, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
        'replaces unsupported UI scale %s with the default',
        (uiScale) => {
            const result = validateStoredPreferences({ ...defaultPreferences, uiScale });

            expect(result.uiScale).toBe(defaultPreferences.uiScale);
        }
    );

    it.each(['1', null, true, {}, undefined])('replaces wrong-type UI scale %s with the default', (uiScale) => {
        const result = validateStoredPreferences({ ...defaultPreferences, uiScale });

        expect(result.uiScale).toBe(defaultPreferences.uiScale);
    });

    it('replaces an out-of-range preRollBars with its default', () => {
        const result = validateStoredPreferences({ ...defaultPreferences, preRollBars: 3 });

        expect(result.preRollBars).toBe(defaultPreferences.preRollBars);
    });

    it('preserves a valid preRollBars from its allowed set', () => {
        const result = validateStoredPreferences({ ...defaultPreferences, preRollBars: 4 });

        expect(result.preRollBars).toBe(4);
    });

    it('accepts midiInputChannel as the literal "all"', () => {
        const result = validateStoredPreferences({ ...defaultPreferences, midiInputChannel: 'all' });

        expect(result.midiInputChannel).toBe('all');
    });

    it('accepts midiInputChannel as a finite channel number', () => {
        const result = validateStoredPreferences({ ...defaultPreferences, midiInputChannel: 7 });

        expect(result.midiInputChannel).toBe(7);
    });

    it('replaces a non-finite midiInputChannel with its default', () => {
        const result = validateStoredPreferences({
            ...defaultPreferences,
            midiInputChannel: Number.POSITIVE_INFINITY,
        });

        expect(result.midiInputChannel).toBe(defaultPreferences.midiInputChannel);
    });

    it('replaces an unknown soloMode value with its default', () => {
        const result = validateStoredPreferences({ ...defaultPreferences, soloMode: 'invalid-mode' });

        expect(result.soloMode).toBe(defaultPreferences.soloMode);
    });

    it('preserves each valid soloMode value', () => {
        expect(validateStoredPreferences({ ...defaultPreferences, soloMode: 'sip' }).soloMode).toBe('sip');
        expect(validateStoredPreferences({ ...defaultPreferences, soloMode: 'pfl' }).soloMode).toBe('pfl');
    });

    it.each([
        { label: 'current schema', blob: { ...defaultPreferences, soloMode: 'afl' } },
        { label: 'older schema', blob: { ...defaultPreferences, preferencesSchemaVersion: 2, soloMode: 'afl' } },
        { label: 'version-less blob', blob: { soloMode: 'afl' } },
    ])('migrates persisted soloMode "afl" to "sip" cleanly ($label)', ({ blob }) => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        warnSpy.mockClear();

        const result = validateStoredPreferences(blob);

        expect(result.soloMode).toBe(defaultPreferences.soloMode);
        expect(warnSpy).not.toHaveBeenCalled();
    });

    it('replaces an invalid panel placement with its default, per panel', () => {
        const result = validateStoredPreferences({
            ...defaultPreferences,
            panelPlacementSidebar: 'center',
            panelPlacementInspector: 'center',
            panelPlacementChat: 'center',
            panelPlacementAi: 'center',
        });

        expect(result.panelPlacementSidebar).toBe(defaultPreferences.panelPlacementSidebar);
        expect(result.panelPlacementInspector).toBe(defaultPreferences.panelPlacementInspector);
        expect(result.panelPlacementChat).toBe(defaultPreferences.panelPlacementChat);
        expect(result.panelPlacementAi).toBe(defaultPreferences.panelPlacementAi);
    });

    it('preserves a valid non-default panel placement', () => {
        const result = validateStoredPreferences({ ...defaultPreferences, panelPlacementSidebar: 'right' });

        expect(result.panelPlacementSidebar).toBe('right');
    });

    it('replaces a gridSubdivision outside the known option set with its default', () => {
        const result = validateStoredPreferences({ ...defaultPreferences, gridSubdivision: 'triplet' });

        expect(result.gridSubdivision).toBe(defaultPreferences.gridSubdivision);
    });

    it('preserves a valid gridSubdivision override', () => {
        const result = validateStoredPreferences({ ...defaultPreferences, gridSubdivision: '1/16' });

        expect(result.gridSubdivision).toBe('1/16');
    });

    it('replaces non-boolean values for every boolean field with their defaults', () => {
        const result = validateStoredPreferences({
            ...defaultPreferences,
            colorblindMode: 'yes',
            snapToGrid: 1,
            snapToZeroCrossing: null,
            showMinimap: 'true',
            metronomeEnabled: 0,
            preRollEnabled: 'false',
            checkForUpdatesAutomatically: 'yes',
        });

        expect(result.colorblindMode).toBe(defaultPreferences.colorblindMode);
        expect(result.snapToGrid).toBe(defaultPreferences.snapToGrid);
        expect(result.snapToZeroCrossing).toBe(defaultPreferences.snapToZeroCrossing);
        expect(result.showMinimap).toBe(defaultPreferences.showMinimap);
        expect(result.metronomeEnabled).toBe(defaultPreferences.metronomeEnabled);
        expect(result.preRollEnabled).toBe(defaultPreferences.preRollEnabled);
        expect(result.checkForUpdatesAutomatically).toBe(false);
    });

    it('preserves true boolean overrides that differ from the defaults', () => {
        const result = validateStoredPreferences({
            ...defaultPreferences,
            colorblindMode: true,
            showMinimap: true,
            metronomeEnabled: true,
            preRollEnabled: true,
            checkForUpdatesAutomatically: true,
        });

        expect(result.colorblindMode).toBe(true);
        expect(result.showMinimap).toBe(true);
        expect(result.metronomeEnabled).toBe(true);
        expect(result.preRollEnabled).toBe(true);
        expect(result.checkForUpdatesAutomatically).toBe(true);
    });

    it('replaces non-finite numeric fields with their defaults', () => {
        const result = validateStoredPreferences({
            ...defaultPreferences,
            autoSaveIntervalMs: 'soon',
            metronomeVolume: Number.NaN,
            defaultVelocity: undefined,
        });

        expect(result.autoSaveIntervalMs).toBe(defaultPreferences.autoSaveIntervalMs);
        expect(result.metronomeVolume).toBe(defaultPreferences.metronomeVolume);
        expect(result.defaultVelocity).toBe(defaultPreferences.defaultVelocity);
    });

    it('preserves valid finite numeric overrides', () => {
        const result = validateStoredPreferences({
            ...defaultPreferences,
            autoSaveIntervalMs: 60_000,
            metronomeVolume: 0.9,
            defaultVelocity: 64,
        });

        expect(result.autoSaveIntervalMs).toBe(60_000);
        expect(result.metronomeVolume).toBe(0.9);
        expect(result.defaultVelocity).toBe(64);
    });

    it('rejects an unsupported autosave interval instead of arming a hot persistence loop', () => {
        const result = validateStoredPreferences({ ...defaultPreferences, autoSaveIntervalMs: 1 });

        expect(result.autoSaveIntervalMs).toBe(defaultPreferences.autoSaveIntervalMs);
    });

    it('preserves valid automatic backup preferences and defaults invalid ones', () => {
        const valid = validateStoredPreferences({
            ...defaultPreferences,
            autoBackupEnabled: false,
            autoBackupIntervalMs: 900_000,
            autoBackupMaxCount: 20,
        });

        expect(valid.autoBackupEnabled).toBe(false);
        expect(valid.autoBackupIntervalMs).toBe(900_000);
        expect(valid.autoBackupMaxCount).toBe(20);

        const invalid = validateStoredPreferences({
            ...defaultPreferences,
            autoBackupEnabled: 'yes',
            autoBackupIntervalMs: 30_000,
            autoBackupMaxCount: 15,
        });

        expect(invalid.autoBackupEnabled).toBe(defaultPreferences.autoBackupEnabled);
        expect(invalid.autoBackupIntervalMs).toBe(defaultPreferences.autoBackupIntervalMs);
        expect(invalid.autoBackupMaxCount).toBe(defaultPreferences.autoBackupMaxCount);
    });

    it.each([
        {
            label: 'current schema, string',
            blob: {
                ...defaultPreferences,
                preferencesSchemaVersion: PREFERENCES_SCHEMA_VERSION,
                voiceCommandKey: 'm',
                theme: 'light',
            },
        },
        {
            label: 'current schema, corrupt',
            blob: {
                ...defaultPreferences,
                preferencesSchemaVersion: PREFERENCES_SCHEMA_VERSION,
                voiceCommandKey: 42,
                theme: 'light',
            },
        },
        {
            label: 'older schema, string',
            blob: {
                ...defaultPreferences,
                preferencesSchemaVersion: 2,
                voiceCommandKey: 'm',
                theme: 'light',
            },
        },
        {
            label: 'older schema, corrupt',
            blob: {
                ...defaultPreferences,
                preferencesSchemaVersion: 2,
                voiceCommandKey: 42,
                theme: 'light',
            },
        },
        { label: 'version-less blob, string', blob: { voiceCommandKey: 'm', theme: 'light' } },
        { label: 'version-less blob, corrupt', blob: { voiceCommandKey: 42, theme: 'light' } },
    ])('drops legacy voiceCommandKey cleanly without warning ($label)', ({ blob }) => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        warnSpy.mockClear();

        const result = validateStoredPreferences(blob);

        expect(result.theme).toBe('light');
        expect(Object.hasOwn(result, 'voiceCommandKey')).toBe(false);
        expect(warnSpy).not.toHaveBeenCalled();
    });
});

describe('validateStoredPreferences — fields absent from a partial stored blob', () => {
    beforeEach(() => {
        vi.spyOn(logger, 'warn').mockImplementation(() => {});
    });

    it('falls back to defaults for keys missing from an older/partial persisted blob', () => {
        // Simulates an upgrade: an older persisted blob only carries a subset of the
        // current schema's keys. Every absent key must fall through to its default
        // (not become `undefined`), while present valid keys are preserved as-is.
        const result = validateStoredPreferences({ theme: 'light', audioLatencyProfile: 'highCapacity' });

        expect(result.theme).toBe('light');
        expect(result.audioLatencyProfile).toBe('highCapacity');
        expect(result.autoSave).toBe(defaultPreferences.autoSave);
        expect(result.soloMode).toBe(defaultPreferences.soloMode);
        expect(result.panelPlacementSidebar).toBe(defaultPreferences.panelPlacementSidebar);
    });

    it('returns the full default set for an empty stored object', () => {
        expect(validateStoredPreferences({})).toEqual(defaultPreferences);
    });
});

describe('validateStoredPreferences — future schema preservation', () => {
    beforeEach(() => {
        vi.spyOn(logger, 'warn').mockImplementation(() => {});
    });

    it('preserves an unknown future version and fields while validating current fields', () => {
        const result = validateStoredPreferences({
            ...defaultPreferences,
            preferencesSchemaVersion: PREFERENCES_SCHEMA_VERSION + 1,
            audioLatencyProfile: 'highCapacity',
            futureSchedulingMode: 'adaptive',
        });

        expect(result.preferencesSchemaVersion).toBe(PREFERENCES_SCHEMA_VERSION + 1);
        expect(result.audioLatencyProfile).toBe('highCapacity');
        expect((result as Record<string, unknown>).futureSchedulingMode).toBe('adaptive');
    });
});

describe('validateStoredPreferences — timeline minimap migration', () => {
    beforeEach(() => {
        vi.spyOn(logger, 'warn').mockImplementation(() => {});
    });

    it('preserves the historically visible minimap for a legacy blob whose false value was never consumed', () => {
        const result = validateStoredPreferences({
            theme: 'light',
            showMinimap: false,
        });

        expect(result.showMinimap).toBe(true);
        expect(result.timelineMinimapHeight).toBe(28);
        expect(result.preferencesSchemaVersion).toBe(PREFERENCES_SCHEMA_VERSION);
    });

    it('honors an explicit hidden choice after the schema-aware migration', () => {
        const result = validateStoredPreferences({
            ...defaultPreferences,
            preferencesSchemaVersion: 1,
            showMinimap: false,
            timelineMinimapHeight: 72,
        });

        expect(result.showMinimap).toBe(false);
        expect(result.timelineMinimapHeight).toBe(72);
    });

    it.each([1.5, Number.NaN, Number.POSITIVE_INFINITY, '1', null])(
        'migrates hidden state to visible when the schema version %s is corrupt',
        (preferencesSchemaVersion) => {
            const result = validateStoredPreferences({
                ...defaultPreferences,
                preferencesSchemaVersion,
                showMinimap: false,
            });

            expect(result.preferencesSchemaVersion).toBe(PREFERENCES_SCHEMA_VERSION);
            expect(result.showMinimap).toBe(true);
        }
    );

    it.each([
        { input: 72.7, expected: 73 },
        { input: -10, expected: 28 },
        { input: 900, expected: 160 },
        { input: Number.NaN, expected: 28 },
        { input: Number.POSITIVE_INFINITY, expected: 28 },
        { input: '72', expected: 28 },
    ])('normalizes stored minimap height $input to $expected', ({ input, expected }) => {
        const result = validateStoredPreferences({
            ...defaultPreferences,
            timelineMinimapHeight: input,
        });

        expect(result.timelineMinimapHeight).toBe(expected);
    });
});

describe('validateStoredPreferences — legacy count-in default migration', () => {
    beforeEach(() => {
        vi.spyOn(logger, 'warn').mockImplementation(() => {});
    });

    it('rewrites a stored recordCountIn of 1 to the new Off default under a retired schema', () => {
        // Schemas 1–2 never consumed recordCountIn, so a stored 1 is the old
        // shipped default, not a choice; schema 3 honors the field and would
        // otherwise silently put every upgraded user behind a count-in.
        const result = validateStoredPreferences({
            ...defaultPreferences,
            preferencesSchemaVersion: 2,
            recordCountIn: 1,
        });

        expect(result.recordCountIn).toBe(0);
        expect(result.preferencesSchemaVersion).toBe(PREFERENCES_SCHEMA_VERSION);
    });

    it.each([2, 4])('preserves an explicit recordCountIn of %s through the same migration', (recordCountIn) => {
        const result = validateStoredPreferences({
            ...defaultPreferences,
            preferencesSchemaVersion: 2,
            recordCountIn,
        });

        expect(result.recordCountIn).toBe(recordCountIn);
    });

    it('keeps an explicit recordCountIn of 1 stored under the current schema', () => {
        const result = validateStoredPreferences({
            ...defaultPreferences,
            preferencesSchemaVersion: PREFERENCES_SCHEMA_VERSION,
            recordCountIn: 1,
        });

        expect(result.recordCountIn).toBe(1);
    });

    it.each([1.5, Number.NaN, 'off', null, undefined])(
        'lets a corrupt recordCountIn (%s) fall to the current default instead of migrating',
        (recordCountIn) => {
            const result = validateStoredPreferences({
                ...defaultPreferences,
                preferencesSchemaVersion: 2,
                recordCountIn,
            });

            expect(result.recordCountIn).toBe(defaultPreferences.recordCountIn);
        }
    );

    it('migrates a version-less blob too: its stored 1 is the old default, never a choice', () => {
        // Mirrors the minimap visibility migration: no schema-aware build wrote
        // this blob, so no explicit recordCountIn choice can exist in it.
        const result = validateStoredPreferences({ recordCountIn: 1 });

        expect(result.recordCountIn).toBe(0);
    });

    it('keeps a bounded list of asked hosted provider identities and drops a corrupt one', () => {
        const asked = ['anthropic', 'openai-compatible https://provider.example/v1'];
        expect(validateStoredPreferences({ ...defaultPreferences, hostedBackendQuestionAsked: asked })).toMatchObject({
            hostedBackendQuestionAsked: asked,
        });

        for (const corrupt of [
            'anthropic',
            null,
            [42],
            [''],
            ['x'.repeat(HOSTED_BACKEND_QUESTION_MAX_IDENTITY_LENGTH + 1)],
            Array.from(
                { length: HOSTED_BACKEND_QUESTION_MAX_IDENTITIES + 1 },
                (_, index) => `endpoint-${String(index)}`
            ),
        ]) {
            expect(
                validateStoredPreferences({ ...defaultPreferences, hostedBackendQuestionAsked: corrupt })
                    .hostedBackendQuestionAsked
            ).toEqual([]);
        }
    });
});
