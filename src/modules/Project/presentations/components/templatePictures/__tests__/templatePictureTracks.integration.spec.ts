import { beforeAll, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerProjectLifecycle } from '#/app/registerProjectLifecycle';
import { trackStore } from '#/modules/Arrangement/stores';
import { registerHandlerMap } from '#/modules/Command/stores';
import { executeAppAction } from '#/modules/Command/useCases';
import { transportStore } from '#/modules/Transport/stores';

import { handleCreateProjectFromTemplate } from '../../../../handlers/projectTemplate/handleCreateProjectFromTemplate';
import { getTemplates } from '../../../../useCases/projectTemplates/templateDefinitions/getTemplates';
import { getTemplatePicture } from '../templatePictures';

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    projectTrackToLiveStrip: vi.fn(),
}));

vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    ensureTrackStrips: vi.fn(() => ({ status: 'ready', externalPluginActivations: [] })),
}));

/** The templates that build their own tracks; the empty project has none to draw. */
const builtTemplates = getTemplates().filter((template) => template.executionBoundary === 'app-action');
const starterIds = builtTemplates.filter((template) => template.category !== 'demo').map((template) => template.id);
const demoIds = builtTemplates.filter((template) => template.category === 'demo').map((template) => template.id);

async function buildAndPicture(templateId: string) {
    await executeAppAction({ type: 'createProjectFromTemplate', payload: { templateId } });

    const picture = getTemplatePicture(templateId);
    const laneTracks = (picture?.lanes ?? []).map((lane) => lane.track);
    const stated = Array.from(picture?.summary.matchAll(/(\d+) BPM/gu) ?? [], (match) => Number(match[1]));
    const wrongTempos = stated.filter((bpm) => bpm !== transportStore.value?.tempo);

    return { tracks: trackStore.value?.tracks ?? [], laneTracks, wrongTempos };
}

/** The names that can be met one after another in `projectNames`, which may hold others between them. */
function namesInProjectOrder(names: readonly string[], projectNames: readonly string[]): string[] {
    let next = 0;
    return names.filter((name) => {
        const found = projectNames.indexOf(name, next);
        if (found === -1) {
            return false;
        }
        next = found + 1;
        return true;
    });
}

describe('template pictures against the templates they stand for', () => {
    beforeAll(() => {
        fillActionDispatchRegisteredPorts();
        registerDeviceEnginePorts();
        registerProjectLifecycle();
        registerHandlerMap({ createProjectFromTemplate: handleCreateProjectFromTemplate });
    });

    it.each(starterIds)('draws %s with a lane for each track, in order, at its tempo', async (templateId) => {
        const { tracks, laneTracks, wrongTempos } = await buildAndPicture(templateId);
        const contentTracks = tracks.filter((track) => track.kind === 'midi' || track.kind === 'audio');

        expect(contentTracks.length).toBeGreaterThan(0);
        expect(laneTracks).toEqual(contentTracks.map((track) => track.name));
        expect(wrongTempos).toEqual([]);
    });

    it.each(demoIds)(
        'draws %s with lanes named for its tracks and folders, in project order, at its tempo',
        async (templateId) => {
            const { tracks, laneTracks, wrongTempos } = await buildAndPicture(templateId);
            const projectNames = tracks
                .filter((track) => track.kind === 'midi' || track.kind === 'audio' || track.kind === 'folder')
                .map((track) => track.name);

            expect(laneTracks.length).toBeGreaterThan(0);
            expect(namesInProjectOrder(laneTracks, projectNames)).toEqual(laneTracks);
            expect(wrongTempos).toEqual([]);
        },
        60_000
    );
});
