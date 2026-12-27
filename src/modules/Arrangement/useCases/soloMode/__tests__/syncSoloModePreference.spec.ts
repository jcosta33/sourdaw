import { stringify } from 'superjson';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import { preferencesStore } from '#/modules/Preferences/stores';
import {
    defaultPreferences,
    onSoloModePreferenceApplied,
    resetPreferences,
    setTimelineMinimapHeight,
    setTrackHeight,
    updatePreferences,
} from '#/modules/Preferences/useCases';

import { defaultSoloModeState, soloModeStore } from '../../../stores/soloModeStore';
import { setSoloMode } from '../setSoloMode';
import { syncSoloModePreference } from '../syncSoloModePreference';

describe('syncSoloModePreference', () => {
    let unsubscribe: (() => void) | null = null;

    beforeEach(() => {
        preferencesStore.trySet(defaultPreferences);
        soloModeStore.set(defaultSoloModeState);
    });

    afterEach(() => {
        unsubscribe?.();
        unsubscribe = null;
        preferencesStore.trySet(defaultPreferences);
        soloModeStore.set(defaultSoloModeState);
    });

    it('applies the saved mode and synchronously follows preference updates and reset', () => {
        updatePreferences({ patch: { soloMode: 'pfl' } });
        unsubscribe = syncSoloModePreference();
        expect(soloModeStore.value?.soloMode).toBe('pfl');

        updatePreferences({ patch: { soloMode: 'sip' } });
        expect(soloModeStore.value?.soloMode).toBe('sip');

        updatePreferences({ patch: { soloMode: 'pfl' } });
        expect(soloModeStore.value?.soloMode).toBe('pfl');

        resetPreferences();
        expect(soloModeStore.value?.soloMode).toBe(defaultPreferences.soloMode);

        unsubscribe();
        unsubscribe = null;
        updatePreferences({ patch: { soloMode: 'pfl' } });
        expect(soloModeStore.value?.soloMode).toBe(defaultPreferences.soloMode);
    });

    it('leaves a session-only toolbar choice alone on unrelated preference writes', () => {
        unsubscribe = syncSoloModePreference();
        setSoloMode('pfl');

        updatePreferences({ patch: { elasticTransientSensitivity: 0.82 } });
        updatePreferences({ patch: { uiScale: 1.25 } });
        updatePreferences({ patch: { theme: 'light' } });
        setTrackHeight('large');
        setTimelineMinimapHeight(32);

        expect(soloModeStore.value?.soloMode).toBe('pfl');
        expect(preferencesStore.value?.soloMode).toBe(defaultPreferences.soloMode);
    });

    it('reapplies an explicit saved choice after a session-only toolbar choice', () => {
        updatePreferences({ patch: { soloMode: 'pfl' } });
        unsubscribe = syncSoloModePreference();
        setSoloMode('sip');

        updatePreferences({ patch: { soloMode: 'pfl' } });

        expect(soloModeStore.value?.soloMode).toBe('pfl');
    });

    it('reapplies the default on Reset even when the saved value is already default', () => {
        unsubscribe = syncSoloModePreference();
        setSoloMode('pfl');

        resetPreferences();

        expect(soloModeStore.value?.soloMode).toBe(defaultPreferences.soloMode);
    });

    it('applies explicit outcomes immediately with pending observers before and after the owner', async () => {
        let releasePending: (() => void) | undefined;
        const pending = new Promise<void>((resolve) => {
            releasePending = resolve;
        });
        const stopEarlier = onSoloModePreferenceApplied(() => pending);
        unsubscribe = syncSoloModePreference();
        const stopLater = onSoloModePreferenceApplied(() => pending);
        try {
            setSoloMode('pfl');
            updatePreferences({ patch: { soloMode: 'sip' } });
            expect(soloModeStore.value?.soloMode).toBe('sip');

            setSoloMode('pfl');
            resetPreferences();
            expect(soloModeStore.value?.soloMode).toBe('sip');
        } finally {
            stopEarlier();
            stopLater();
            releasePending?.();
        }
        await pending;
    });

    it('applies the preference when an earlier observer throws and reports the observer failure', () => {
        const error = new Error('observer refused');
        const warning = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        const stopThrowing = onSoloModePreferenceApplied(() => {
            throw error;
        });
        unsubscribe = syncSoloModePreference();
        try {
            setSoloMode('pfl');
            resetPreferences();
            expect(soloModeStore.value?.soloMode).toBe('sip');
            expect(warning).toHaveBeenCalledWith('Error in event handler for preferences.soloModeApplied:', error);
        } finally {
            stopThrowing();
            warning.mockRestore();
        }
    });

    it('loads an already saved mode from the client preferences key on a fresh mount', async () => {
        window.localStorage.setItem('sourdaw-preferences', stringify({ ...defaultPreferences, soloMode: 'pfl' }));
        vi.resetModules();
        const [
            { preferencesStore: loadedPreferences },
            { soloModeStore: freshSoloMode },
            { syncSoloModePreference: sync },
        ] = await Promise.all([
            import('#/modules/Preferences/stores'),
            import('../../../stores/soloModeStore'),
            import('../syncSoloModePreference'),
        ]);
        const stop = sync();
        try {
            expect(loadedPreferences.value?.soloMode).toBe('pfl');
            expect(freshSoloMode.value?.soloMode).toBe('pfl');
        } finally {
            stop();
            window.localStorage.removeItem('sourdaw-preferences');
        }
    });

    it('migrates legacy persisted soloMode "afl" from client preferences key to "sip" on a fresh mount', async () => {
        window.localStorage.setItem('sourdaw-preferences', stringify({ ...defaultPreferences, soloMode: 'afl' }));
        vi.resetModules();
        const [
            { preferencesStore: loadedPreferences },
            { soloModeStore: freshSoloMode },
            { syncSoloModePreference: sync },
        ] = await Promise.all([
            import('#/modules/Preferences/stores'),
            import('../../../stores/soloModeStore'),
            import('../syncSoloModePreference'),
        ]);
        const stop = sync();
        try {
            expect(loadedPreferences.value?.soloMode).toBe('sip');
            expect(freshSoloMode.value?.soloMode).toBe('sip');
        } finally {
            stop();
            window.localStorage.removeItem('sourdaw-preferences');
        }
    });
});
