import { type AppAction } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    AppActionBlockedError,
    AppActionConflictError,
    AppActionProtectionRefusedError,
} from '../errors/AppActionExecutionError';

import { describeAppActionRefusal } from './describeAppActionRefusal';
import { executeAppAction, type ExecuteAppActionOptions } from './executeAppAction';

/**
 * Dispatch entry point for actions a person triggered from the UI.
 *
 * `executeAppAction` refuses a mutation on a repair-required or brief-locked
 * project, or one that would write a locked clip or a frozen track, by
 * rejecting, and every UI caller drops that promise on the floor, so the
 * refusal reached the user as nothing but an unhandled rejection. Here the
 * refusal becomes a warning notification, naming the protected target when
 * there is one, and the promise resolves; every other failure still
 * propagates to the caller unchanged.
 */
export async function executeUserAppAction(action: AppAction, options?: ExecuteAppActionOptions): Promise<void> {
    try {
        await executeAppAction(action, options);
    } catch (error) {
        if (!(error instanceof AppActionConflictError)) {
            throw error;
        }
        if (
            (action.type === 'setTempo' || action.type === 'editTempoMap') &&
            error instanceof AppActionBlockedError &&
            error.reason
        ) {
            notifyUser(error.reason, 'warning');
            return;
        }
        if (error instanceof AppActionProtectionRefusedError) {
            notifyUser(describeAppActionRefusal(action.type, error.reason), 'warning');
            return;
        }
        // A pitch commit conflicts when its source moved mid-render, not because the project is locked.
        if (action.type === 'commitPitchEdit' && error.reason) {
            notifyUser(error.reason, 'warning');
            return;
        }
        notifyUser(describeAppActionRefusal(action.type), 'warning');
    }
}
