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
const builtTemplateIds = getTemplates()
    .filter((template) => template.executionBoundary === 'app-action')
    .map((template) => template.id);

describe('template pictures against the templates they stand for', () => {
    beforeAll(() => {
        fillActionDispatchRegisteredPorts();
        registerDeviceEnginePorts();
        registerProjectLifecycle();
        registerHandlerMap({ createProjectFromTemplate: handleCreateProjectFromTemplate });
    });

    it.each(builtTemplateIds)('draws %s with a lane for each track, in order, at its tempo', async (templateId) => {
        await executeAppAction({ type: 'createProjectFromTemplate', payload: { templateId } });

        const tracks = trackStore.value?.tracks ?? [];
        const contentTracks = tracks.filter((track) => track.kind === 'midi' || track.kind === 'audio');
        const picture = getTemplatePicture(templateId);
        const lanes = picture?.lanes ?? [];
        const stated = Array.from(picture?.summary.matchAll(/(\d+) BPM/gu) ?? [], (match) => Number(match[1]));

        expect(contentTracks.length).toBeGreaterThan(0);
        expect(lanes.map((lane) => lane.track)).toEqual(contentTracks.map((track) => track.name));
        expect(stated.filter((bpm) => bpm !== transportStore.value?.tempo)).toEqual([]);
    });
});
