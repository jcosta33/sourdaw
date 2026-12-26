import { logger } from '#/infra/logger/appLogger';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type OverdubControllerRowsSnapshot } from '../../events/midiAppActions';

import { type DetachedOverdubClip } from './detachPendingOverdubPass';

type OverdubRowKinds = {
    hasNotes: boolean;
    hasControllers: boolean;
};

function hasRowKinds(
    pass: readonly DetachedOverdubClip[],
    clips: readonly OverdubControllerRowsSnapshot[] | null
): OverdubRowKinds {
    if (clips !== null) {
        return {
            hasNotes: clips.some((clip) => (clip.notes?.length ?? 0) > 0),
            hasControllers: clips.some((clip) => clip.cc.length > 0 || clip.pitchBend.length > 0),
        };
    }
    return {
        hasNotes: pass.some(({ buffer }) => buffer.notes.length > 0),
        hasControllers: pass.some(({ buffer }) => buffer.cc.length > 0 || buffer.pitchBend.length > 0),
    };
}

function overdubFailureMessage({ hasNotes, hasControllers }: OverdubRowKinds): string {
    if (hasNotes && hasControllers) {
        return 'Overdub recording could not be saved — its controller data and held notes were not kept.';
    }
    if (hasNotes) {
        return 'Overdub recording could not be saved — its held notes were not kept.';
    }
    return 'Overdub recording could not be saved — its controller data was not kept.';
}

export function reportOverdubPassFailure(
    pass: readonly DetachedOverdubClip[],
    clips: readonly OverdubControllerRowsSnapshot[] | null,
    error: unknown
): void {
    logger.warn('[MIDI] Recording the overdub controllers failed:', error);
    notifyUser(overdubFailureMessage(hasRowKinds(pass, clips)), 'warning');
}
