import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerProjectLifecycle } from '#/app/registerProjectLifecycle';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { registerHandlerMap } from '#/modules/Command/stores';
import { executeAppAction, getUndoRedoHandlers } from '#/modules/Command/useCases';
import { createCrdtDoc, registerCrdtStorageRuntime } from '#/modules/CrdtDocument/useCases';
import { getMidiNoteTransformHandlers } from '#/modules/MIDI/useCases';

import { handleCreateProjectFromTemplate } from '../../../../handlers/projectTemplate/handleCreateProjectFromTemplate';

export async function loadGlassCanopyDemo(): Promise<void> {
    registerCrdtStorageRuntime();
    fillActionDispatchRegisteredPorts();
    registerDeviceEnginePorts();
    registerProjectLifecycle();
    registerProjectSlotProjections();
    registerHandlerMap({
        createProjectFromTemplate: handleCreateProjectFromTemplate,
        ...getMidiNoteTransformHandlers(),
        ...getUndoRedoHandlers(),
    });
    createCrdtDoc('root');
    await executeAppAction({ type: 'createProjectFromTemplate', payload: { templateId: 'demo-glass-canopy' } });
}
