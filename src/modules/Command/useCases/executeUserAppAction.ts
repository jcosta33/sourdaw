import { type AppAction } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    AppActionAdmissionRefusedError,
    AppActionBlockedError,
    AppActionConflictError,
} from '../errors/AppActionExecutionError';

import { describeAppActionRefusal } from './describeAppActionRefusal';
import { executeAppAction, type ExecuteAppActionOptions } from './executeAppAction';

/**
 * Dispatch entry point for actions a person triggered from the UI.
 *
 * `executeAppAction` refuses a mutation on a repair-required or brief-locked
 * project, or when a handler conflicts with current state (including a locked
 * clip or frozen track), by rejecting, and every UI caller drops that promise
 * on the floor, so the refusal reached the user as nothing but an unhandled
 * rejection. Here the refusal becomes a warning notification, showing the
 * handler conflict or protection reason when there is one, and the promise
 * resolves; every other failure still propagates to the caller unchanged.
 */
export async function executeUserAppAction(action: AppAction, options?: ExecuteAppActionOptions): Promise<void> {
    try {
        await executeAppAction(action, options);
    } catch (error) {
        if (!(error instanceof AppActionConflictError)) {
            throw error;
        }
        if (error.reported) {
            return;
        }
        if (error instanceof AppActionBlockedError) {
            if ((action.type === 'setTempo' || action.type === 'editTempoMap') && error.reason) {
                notifyUser(error.reason, 'warning');
                return;
            }
            notifyUser(describeAppActionRefusal(action.type), 'warning');
            return;
        }
        if (error instanceof AppActionAdmissionRefusedError) {
            notifyUser(describeAppActionRefusal(action.type), 'warning');
            return;
        }
        notifyUser(describeAppActionRefusal(action.type, error.reason), 'warning');
    }
}
