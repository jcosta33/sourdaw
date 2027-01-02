import { execFileSync } from 'node:child_process';

import { describe, expect, it } from 'vitest';

import { isPersistedProjectStatePath, SAVED_PROJECT_STATE_SURFACES } from '../savedProjectStatePaths.ts';

function trackedPathsLowercased(): readonly string[] {
    return execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
        .split('\0')
        .filter((path) => path !== '')
        .map((path) => path.toLowerCase());
}

describe('SAVED_PROJECT_STATE_SURFACES', () => {
    it('classifies the version storage owner without admitting unrelated repositories', () => {
        expect(isPersistedProjectStatePath('src/modules/ProjectVersioning/stores/createVersionControlStorage.ts')).toBe(
            true
        );
        expect(isPersistedProjectStatePath('src/modules/ProjectVersioning/repositories/unrelated.ts')).toBe(false);
    });

    it('classifies retained ProjectVersioning serialization and milestone owners as persisted state', () => {
        const retainedProjectVersioningPaths = [
            'src/modules/ProjectVersioning/models/ProjectVersion.ts',
            'src/modules/ProjectVersioning/useCases/versionControl/createProjectVersion.ts',
            'src/modules/ProjectVersioning/useCases/versionControl/restoreVersion.ts',
            'src/modules/ProjectVersioning/useCases/versionControl/branching/createVersionBranch.ts',
            'src/modules/ProjectVersioning/useCases/versionControl/snapshotHelpers/captureSnapshot.ts',
            'src/modules/ProjectVersioning/useCases/versionControl/snapshotHelpers/restoreSnapshot.ts',
        ];

        for (const path of retainedProjectVersioningPaths) {
            expect(isPersistedProjectStatePath(path), path).toBe(true);
        }
    });

    it('classifies Arrangement recorded clip inverse producers and replay routes as persisted state', () => {
        const recordedClipInversePaths = [
            'src/modules/Arrangement/handlers/clip/handleCrossfadeClips.ts',
            'src/modules/Arrangement/handlers/clip/handleRestoreCrossfadeClips.ts',
            'src/modules/Arrangement/handlers/clip/handleTrimClipStart.ts',
            'src/modules/Arrangement/handlers/clip/handleRestoreAudioClipStartTrim.ts',
            'src/modules/Arrangement/handlers/restore/handleRestoreClip.ts',
            'src/modules/Arrangement/handlers/clipStretch/handleRestoreClipStretchState.ts',
            'src/modules/Arrangement/useCases/clipEditing/crossfadeClips.ts',
            'src/modules/Arrangement/useCases/clipEditing/trimClipStart.ts',
            'src/modules/Arrangement/useCases/clip/moveClip.ts',
            'src/modules/Arrangement/useCases/clipLoop/restoreClipLoopLength.ts',
            'src/modules/Arrangement/useCases/clipStretch/restoreClipStretchState.ts',
            'src/modules/Arrangement/handlers/clipGainEnvelope/handleSetClipGainEnvelope.ts',
            'src/modules/Arrangement/useCases/restoreStripSilenceState.ts',
            'src/modules/Arrangement/useCases/captureTrackClipStates.ts',
            'src/modules/Arrangement/useCases/stripSilenceStateRestorable.ts',
        ];

        for (const path of recordedClipInversePaths) {
            expect(isPersistedProjectStatePath(path), path).toBe(true);
        }
    });

    it('excludes read-only, selection/UI, and similarly named unrelated paths from persisted state', () => {
        const excludedPaths = [
            'src/modules/Arrangement/useCases/clipSelection/selectClip.ts',
            'src/modules/Arrangement/useCases/clipGainEnvelope/getAllClipGainEnvelopes.ts',
            'src/modules/Arrangement/useCases/timelineInteractions/hitTestClip/hitTestClip.ts',
            'src/modules/Arrangement/presentations/views/ArrangementView.tsx',
            'src/modules/Arrangement/useCases/addTrack.ts',
            'src/modules/AgentStudio/presentations/clipEditingPreview.tsx',
        ];

        for (const path of excludedPaths) {
            expect(isPersistedProjectStatePath(path), path).toBe(false);
        }
    });

    it('names a tracked path with every exact and prefix matcher, so a moved owner cannot silently drop out', () => {
        const tracked = trackedPathsLowercased();
        const dead = SAVED_PROJECT_STATE_SURFACES.flatMap(({ matcher }) => {
            if (matcher.kind === 'exact') {
                return tracked.includes(matcher.value) ? [] : [`exact:${matcher.value}`];
            }
            if (matcher.kind === 'prefix') {
                return tracked.some((path) => path.startsWith(matcher.value)) ? [] : [`prefix:${matcher.value}`];
            }
            return [];
        });
        const checked = SAVED_PROJECT_STATE_SURFACES.filter(
            ({ matcher }) => matcher.kind === 'exact' || matcher.kind === 'prefix'
        );

        expect(checked.length).toBeGreaterThan(0);
        expect(dead).toEqual([]);
    });
});
