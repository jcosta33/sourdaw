import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerKernelPorts } from '#/app/registerKernelPorts';
import { automationStore } from '#/modules/Automation/stores';
import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { type Macro } from '../../../models/Macro';
import { clearHandlerRegistry, registerHandlerMap } from '../../../stores/handlerRegistry';
import { macroStore } from '../../../stores/macroStore';
import { clearUndoHistory } from '../../clearUndoHistory';
import { resetActionReplayAuthority } from '../../resetActionReplayAuthority';
import { playMacro } from '../playback';

registerKernelPorts();

// Playback re-runs recorded steps as it always did: a handler's own `execute`
// guards are the only refusal, so a `validate` that is stricter than `execute`
// must not stop a step the recording once admitted. Each stub below refuses in
// `validate` and admits in `execute`, and playback dispatches it through the
// real executeAppAction, one stub per dispatch site in playback.

const MACRO_ID = 'replay-recorded';
const executed: string[] = [];

const refusingValidate = () => false;

function recordExecution(type: string): () => void {
    return () => {
        executed.push(type);
    };
}

function registerStubHandlers(): void {
    registerHandlerMap({
        setEditingTool: createHandler<'setEditingTool'>({
            undoable: false,
            describe: () => ({ label: 'Stub editing tool' }),
            validate: refusingValidate,
            execute: recordExecution('setEditingTool'),
        }),
        addAutomationLane: createHandler<'addAutomationLane'>({
            undoable: false,
            describe: () => ({ label: 'Stub automation lane' }),
            validate: refusingValidate,
            execute: recordExecution('addAutomationLane'),
        }),
        editTempoMap: createHandler<'editTempoMap'>({
            undoable: false,
            describe: () => ({ label: 'Stub tempo map' }),
            validate: refusingValidate,
            execute: recordExecution('editTempoMap'),
        }),
    });
}

function storeMacro(actions: readonly AppAction[]): void {
    const macro: Macro = { id: MACRO_ID, name: 'Replay recorded', actions: [...actions], createdAt: 0 };
    macroStore.set({ macros: [macro], recording: false, currentRecording: [] });
}

describe('playMacro replaying a step its handler validate would refuse', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        clearHandlerRegistry();
        clearUndoHistory();
        resetActionReplayAuthority();
        automationStore.set({ lanes: [] });
        executed.length = 0;
        registerStubHandlers();
    });

    afterEach(() => {
        clearHandlerRegistry();
        clearUndoHistory();
        resetActionReplayAuthority();
        automationStore.set({ lanes: [] });
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
    });

    it('executes a recorded step dispatched as recorded', async () => {
        storeMacro([{ type: 'setEditingTool', payload: { tool: 'marquee' } }]);

        await playMacro(MACRO_ID);

        expect(executed).toEqual(['setEditingTool']);
    });

    it('executes a recorded generated create', async () => {
        storeMacro([
            {
                type: 'addAutomationLane',
                payload: { trackId: 'track-1', parameterId: 'gain', parameterName: 'Gain', laneId: 'recorded-lane' },
            },
        ]);

        await playMacro(MACRO_ID);

        expect(executed).toEqual(['addAutomationLane']);
    });

    it('executes a recorded tempo map edit', async () => {
        storeMacro([{ type: 'editTempoMap', payload: { edit: { type: 'add', beat: 4, tempo: 90 } } }]);

        await playMacro(MACRO_ID);

        expect(executed).toEqual(['editTempoMap']);
    });
});
