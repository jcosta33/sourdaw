import { beforeAll, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerProjectLifecycle } from '#/app/registerProjectLifecycle';
import { markerStore } from '#/modules/Arrangement/stores';
import { registerHandlerMap } from '#/modules/Command/stores';
import { executeAppAction } from '#/modules/Command/useCases';

import { handleCreateProjectFromTemplate } from '../../../../handlers/projectTemplate/handleCreateProjectFromTemplate';
import { arrangementStore } from '../../../../stores/arrangementStore';
import { getTemplates } from '../getTemplates';

vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/useCases')>()),
    projectTrackToLiveStrip: vi.fn(),
}));

vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    ensureTrackStrips: vi.fn(() => ({ status: 'ready', externalPluginActivations: [] })),
}));

/** Templates built by an app action carry their own content; the rest start an empty project. */
const shippedTemplateIds = getTemplates()
    .filter((template) => template.executionBoundary === 'app-action')
    .map((template) => template.id);

describe('shipped template and demo markers', () => {
    beforeAll(() => {
        fillActionDispatchRegisteredPorts();
        registerDeviceEnginePorts();
        registerProjectLifecycle();
        registerHandlerMap({ createProjectFromTemplate: handleCreateProjectFromTemplate });
    });

    it.each(shippedTemplateIds)('%s repeats no section as a marker', async (templateId) => {
        await executeAppAction({ type: 'createProjectFromTemplate', payload: { templateId } });

        const { markers = [], sections = [] } = markerStore.value ?? {};
        const repeats = markers.filter((marker) =>
            sections.some((section) => section.startBeat === marker.beat && section.name === marker.name)
        );

        // String Orchestra is the one shipped template without sections; anywhere else, none means nothing was built.
        expect(sections.length > 0).toBe(templateId !== 'string-orchestra');
        expect(repeats.map((marker) => [marker.name, marker.beat])).toEqual([]);

        const active = arrangementStore.value?.arrangements.find(
            (arrangement) => arrangement.id === arrangementStore.value?.activeArrangementId
        );
        expect(active?.markers?.markers).toEqual(markers);
    });
});
