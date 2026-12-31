import { logger } from '#/infra/logger/appLogger';
import { executeUserAppAction, isAppActionCommittedError } from '#/modules/Command/useCases';
import { type AppAction, type AppActionType } from '#/utils/handlerContract';
import { notifyUser } from '#/utils/Notification/notifyUser';

type FailureNotice = { committed: string; failed: string };

const FAILURE_NOTICES: Partial<Record<AppActionType, FailureNotice>> = {
    addMidiFx: {
        committed: 'The MIDI effect was added to the project, but completion needs attention.',
        failed: 'The MIDI effect could not be added to the project.',
    },
    removeMidiFx: {
        committed: 'The MIDI effect was removed from the project, but completion needs attention.',
        failed: 'The MIDI effect could not be removed from the project.',
    },
    bypassMidiFx: {
        committed: 'The MIDI effect bypass was changed in the project, but completion needs attention.',
        failed: 'The MIDI effect bypass could not be changed in the project.',
    },
};

export async function dispatchUserMidiFxAction(action: AppAction): Promise<void> {
    try {
        await executeUserAppAction(action);
    } catch (error) {
        logger.error(new Error(`Failed to execute MIDI FX action: ${action.type}`, { cause: error }));

        const notice = FAILURE_NOTICES[action.type];
        if (!notice) {
            return;
        }
        if (isAppActionCommittedError(error)) {
            notifyUser(notice.committed, 'warning');
            return;
        }
        notifyUser(notice.failed, 'error');
    }
}
