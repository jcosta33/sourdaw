import { parse, stringify } from 'superjson';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { defaultPreferences } from '../../models/Preferences';
import { preferencesStore } from '../preferencesStore';

describe('preferencesStore', () => {
    beforeEach(() => {});

    it('should have initial preferences', () => {
        expect(preferencesStore.value).toBeDefined();
        expect(preferencesStore.value).toHaveProperty('theme');
        expect(preferencesStore.value).toHaveProperty('autoSave');
    });

    it('should update preferences', () => {
        const original = preferencesStore.value;
        preferencesStore.update((state) => ({
            ...state!,
            theme: 'light',
        }));

        expect(preferencesStore.value?.theme).toBe('light');

        preferencesStore.set(original);
    });
});

describe('preferencesStore — present-but-corrupt persisted blob', () => {
    const STORAGE_KEY = 'sourdaw-preferences';

    beforeEach(() => {
        window.localStorage.clear();
    });

    afterEach(() => {
        window.localStorage.clear();
    });

    it('returns the schema-validated form (not the raw corrupt blob) when a present blob has invalid fields', async () => {
        // A non-null but schema-invalid blob already present in localStorage at
        // store-module load: `theme` is null (invalid enum) and `autoSave` is a
        // string. The createStore seeding guard ("seed only when storage is
        // null") would otherwise leave these raw values in `.value`.
        window.localStorage.setItem(STORAGE_KEY, stringify({ theme: null, autoSave: 'yes', uiScale: 1.5 }));

        // The singleton is built at module init; force a fresh instance so
        // createStore sanitizes the corrupt blob we just seeded.
        vi.resetModules();
        const fresh = (await import('../preferencesStore')).preferencesStore;

        // Read boundary must return the sanitized form: invalid fields fall back
        // to defaults, valid fields are preserved.
        expect(fresh.value?.theme).toBe('system');
        expect(fresh.value?.autoSave).toBe(true);
        expect(fresh.value?.uiScale).toBe(1.5);

        // And the validated form is the actual stored form (write-through), so a
        // later consumer reading the raw blob also sees the sanitized values.
        const persisted = window.localStorage.getItem(STORAGE_KEY);
        expect(persisted).not.toBeNull();
        expect(persisted).not.toContain('"theme":null');
    });
});

describe('preferencesStore — empty persisted storage (first run)', () => {
    const STORAGE_KEY = 'sourdaw-preferences';

    beforeEach(() => {
        window.localStorage.clear();
    });

    afterEach(() => {
        window.localStorage.clear();
    });

    it('seeds localStorage under the "sourdaw-preferences" wire key with defaultPreferences on first load', async () => {
        vi.resetModules();
        const fresh = (await import('../preferencesStore')).preferencesStore;

        expect(fresh.value).toEqual(defaultPreferences);

        const persisted = window.localStorage.getItem(STORAGE_KEY);
        expect(persisted).not.toBeNull();
        expect(parse(persisted as string)).toEqual(defaultPreferences);
    });

    it('persists a subsequent set() under the same wire key in superjson format', async () => {
        vi.resetModules();
        const fresh = (await import('../preferencesStore')).preferencesStore;

        fresh.set({ ...defaultPreferences, theme: 'light', audioLatencyProfile: 'highCapacity' });

        const persisted = window.localStorage.getItem(STORAGE_KEY);
        expect(persisted).not.toBeNull();
        expect(parse(persisted as string)).toMatchObject({
            theme: 'light',
            audioLatencyProfile: 'highCapacity',
        });
    });

    it('loads the last Elastic transient sensitivity from the existing preferences key', async () => {
        vi.resetModules();
        const fresh = (await import('../preferencesStore')).preferencesStore;
        fresh.trySet({ ...defaultPreferences, elasticTransientSensitivity: 0.82 });

        vi.resetModules();
        const reloaded = (await import('../preferencesStore')).preferencesStore;
        expect(reloaded.value?.elasticTransientSensitivity).toBe(0.82);
        expect(parse(window.localStorage.getItem(STORAGE_KEY) as string)).toMatchObject({
            elasticTransientSensitivity: 0.82,
        });
    });

    it('seeds a visible 28px minimap under the current preferences schema', async () => {
        vi.resetModules();
        const fresh = (await import('../preferencesStore')).preferencesStore;

        expect(fresh.value).toMatchObject({
            preferencesSchemaVersion: 3,
            showMinimap: true,
            timelineMinimapHeight: 28,
        });
    });
});

describe('preferencesStore — legacy minimap visibility migration', () => {
    const STORAGE_KEY = 'sourdaw-preferences';

    beforeEach(() => {
        window.localStorage.clear();
    });

    afterEach(() => {
        window.localStorage.clear();
    });

    it('writes the migrated visible baseline back once, then honors a later explicit hidden choice', async () => {
        window.localStorage.setItem(STORAGE_KEY, stringify({ showMinimap: false, theme: 'light' }));
        vi.resetModules();
        const fresh = (await import('../preferencesStore')).preferencesStore;

        expect(fresh.value).toMatchObject({
            preferencesSchemaVersion: 3,
            showMinimap: true,
            timelineMinimapHeight: 28,
        });

        fresh.set({ ...fresh.value!, showMinimap: false });
        vi.resetModules();
        const reloaded = (await import('../preferencesStore')).preferencesStore;

        expect(reloaded.value?.showMinimap).toBe(false);
        expect(reloaded.value?.preferencesSchemaVersion).toBe(3);
    });
});

describe('preferencesStore — legacy count-in default migration', () => {
    const STORAGE_KEY = 'sourdaw-preferences';

    beforeEach(() => {
        window.localStorage.clear();
    });

    afterEach(() => {
        window.localStorage.clear();
    });

    it('rewrites the retired inert recordCountIn default to Off at boot, then honors an explicit later choice', async () => {
        // A schema-2 blob carrying recordCountIn: 1 holds the never-consumed
        // old default; boot must not turn it into a live count-in. After the
        // migrated blob is written back under the current schema, an explicit
        // 1 recorded by the user survives the next boot.
        window.localStorage.setItem(
            STORAGE_KEY,
            stringify({ preferencesSchemaVersion: 2, recordCountIn: 1, theme: 'light' })
        );
        vi.resetModules();
        const fresh = (await import('../preferencesStore')).preferencesStore;

        expect(fresh.value).toMatchObject({ recordCountIn: 0, theme: 'light' });

        fresh.set({ ...fresh.value!, recordCountIn: 1 });
        vi.resetModules();
        const reloaded = (await import('../preferencesStore')).preferencesStore;

        expect(reloaded.value?.recordCountIn).toBe(1);
    });

    it('preserves explicit recordCountIn choices of 2 and 4 stored under the retired schema', async () => {
        window.localStorage.setItem(
            STORAGE_KEY,
            stringify({ preferencesSchemaVersion: 2, recordCountIn: 2, theme: 'dark' })
        );
        vi.resetModules();
        const fresh = (await import('../preferencesStore')).preferencesStore;

        expect(fresh.value?.recordCountIn).toBe(2);
    });
});

describe('preferencesStore — legacy voiceCommandKey removal', () => {
    const STORAGE_KEY = 'sourdaw-preferences';

    beforeEach(() => {
        window.localStorage.clear();
    });

    afterEach(() => {
        window.localStorage.clear();
    });

    it('strips a legacy voiceCommandKey from the store value and persisted storage on load', async () => {
        window.localStorage.setItem(
            STORAGE_KEY,
            stringify({
                ...defaultPreferences,
                preferencesSchemaVersion: 3,
                voiceCommandKey: 'm',
                theme: 'light',
            })
        );
        vi.resetModules();
        const fresh = (await import('../preferencesStore')).preferencesStore;

        expect(fresh.value?.theme).toBe('light');
        expect(Object.hasOwn(fresh.value!, 'voiceCommandKey')).toBe(false);

        const persisted = parse<Record<string, unknown>>(window.localStorage.getItem(STORAGE_KEY) as string);
        expect(persisted.theme).toBe('light');
        expect(Object.hasOwn(persisted, 'voiceCommandKey')).toBe(false);
    });
});
