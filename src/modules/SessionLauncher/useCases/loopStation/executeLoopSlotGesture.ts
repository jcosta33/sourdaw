import { executeUserAppAction } from '#/modules/Command/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { type AppAction } from '#/utils/handlerContract';

export function executeLoopSlotGesture(
    payload: Extract<AppAction, { type: 'editLoopStationSlot' }>['payload'],
    skipUndo = false
): Promise<void> {
    const root = captureProjectRootIdentity();
    function isCurrent(): boolean {
        return root === captureProjectRootIdentity();
    }
    return executeUserAppAction(
        { type: 'editLoopStationSlot', payload },
        { skipUndo, skipMacroRecording: true, shouldExecute: isCurrent, shouldCommit: isCurrent }
    );
}
