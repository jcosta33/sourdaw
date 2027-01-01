import { updateClip } from '../../repositories/track/updateClip';
import { type Clip } from '../../stores/trackStore';

export function setClipFollowAction(clipId: string, followAction: Clip['followAction'] | null): boolean {
    return updateClip(clipId, (context) => {
        if (followAction === null) {
            const next = { ...context };
            delete next.followAction;
            return next;
        }
        return { ...context, followAction };
    });
}
