import { trackStore } from '#/modules/Arrangement/stores';
import { captureProjectIdentity } from '#/modules/CrdtDocument/useCases';
import { createHandler } from '#/utils/createHandler';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { describeDetectedKey } from '../../useCases/describeDetectedKey';
import { detectKeyAsync } from '../../useCases/detectKeyAsync';

let active: AbortController | undefined;

function clipBufferId(clipId: string): string | undefined {
    return trackStore.value?.tracks.flatMap((track) => track.clips).find((clip) => clip.id === clipId)?.audioBufferId;
}

export const handleDetectKey = createHandler<'detectKey'>({
    execute: async (action) => {
        const { clipId } = action.payload;
        const bufferId = clipBufferId(clipId);
        if (!bufferId) {
            return;
        }

        active?.abort();
        const request = new AbortController();
        active = request;
        const project = captureProjectIdentity();
        function current(): boolean {
            return !request.signal.aborted && project === captureProjectIdentity() && clipBufferId(clipId) === bufferId;
        }
        try {
            const key = await detectKeyAsync(bufferId, request.signal);
            if (current()) {
                notifyUser(describeDetectedKey(key));
            }
        } catch {
            if (current()) {
                notifyUser('Could not analyse the key. Try again.', 'error');
            }
        } finally {
            if (active === request) {
                active = undefined;
            }
        }
    },
    describe: () => ({ label: 'Detect key from audio' }),
    historyNavigationWait: 'none',
    undoable: false,
});
