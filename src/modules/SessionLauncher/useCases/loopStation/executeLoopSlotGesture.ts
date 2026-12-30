import { executeUserAppAction } from '#/modules/Command/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { type AppAction } from '#/utils/handlerContract';

export function executeLoopSlotGesture(
    payload: Extract<AppAction, { type: 'editLoopStationSlot' }>['payload']
): Promise<void> {
    const root = captureProjectRootIdentity();
    function isCurrent(): boolean {
        return root === captureProjectRootIdentity();
    }
    // A Clear with no take to bring back must not drop Redo.
    const skipUndo = payload.kind === 'clear' && payload.expectedBufferId === undefined;
    return executeUserAppAction(
        { type: 'editLoopStationSlot', payload },
        { skipUndo, skipMacroRecording: true, shouldExecute: isCurrent, shouldCommit: isCurrent }
    );
}
