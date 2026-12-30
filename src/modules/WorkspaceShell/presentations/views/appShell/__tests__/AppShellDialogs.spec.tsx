import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import { defaultOnboardingState, onboardingStore } from '#/modules/Onboarding/stores';

import { TrackDummy } from '../../../../__tests__/TrackDummy';

import { useOnboardingStart } from '../AppShellDialogs';

const masterOnlyTrack = (): ReturnType<typeof TrackDummy.create> =>
    TrackDummy.create({
        id: 'master',
        name: 'Master',
        kind: 'master',
        hidden: true,
        clips: [],
        alternatives: [{ id: 'master-alt', name: 'Main', clips: [] }],
        activeAlternativeId: 'master-alt',
    });

describe('useOnboardingStart', () => {
    beforeEach(() => {
        window.localStorage.removeItem('wd:onboarding-completed');
        onboardingStore.set(defaultOnboardingState);
        trackStore.set(defaultTrackState);
    });

    it('starts the tour for a project whose only track is the hidden Master', () => {
        trackStore.set({ ...defaultTrackState, tracks: [masterOnlyTrack()] });

        renderHook(() => useOnboardingStart({ projectInitialized: true, alphaDismissed: true }));

        expect(onboardingStore.value?.active).toBe(true);
    });

    it('starts the tour for a project with recorded or imported material', () => {
        trackStore.set({ ...defaultTrackState, tracks: [TrackDummy.create()] });

        renderHook(() => useOnboardingStart({ projectInitialized: true, alphaDismissed: true }));

        expect(onboardingStore.value?.active).toBe(true);
    });
});
