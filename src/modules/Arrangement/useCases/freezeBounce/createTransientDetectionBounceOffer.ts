import { getAudioContext } from '#/modules/AudioEngine/useCases';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { readProductTransientSourceLimitSeconds } from '#/modules/ElasticAudio/useCases';
import { getSettledProjectId } from '#/modules/Project/stores';
import { readSecondsAtBeat } from '#/modules/Transport/stores';
import { type NotificationAction } from '#/utils/Notification/notificationEventBus';
import { TRACK_RENDER_CHANNEL_COUNT } from '#/utils/trackRenderChannelCount';

import { trackStore } from '../../stores/trackStore';

import { AUTO_TAIL_SECONDS } from './renderOffline';
import { resolveBounceSpan } from './resolveBounceSpan';

/** The longest file a bounce renders that detection can still read. */
function readLongestReadableBounceSeconds(): number {
    return readProductTransientSourceLimitSeconds({
        sampleRate: getAudioContext().sampleRate,
        channelCount: TRACK_RENDER_CHANNEL_COUNT,
    });
}

/**
 * The clip and its track, when bouncing that track to a new one would give a file detection can read.
 * The bounce prints the active lane from its first clip to its last, and its tail can add to that.
 */
function findReadableBounce(clipId: string) {
    const track = trackStore.value?.tracks.find((candidate) => candidate.clips.some((clip) => clip.id === clipId));
    const clip = track?.clips.find((candidate) => candidate.id === clipId);
    if (!track || !clip) {
        return null;
    }
    const { startBeat, endBeat } = resolveBounceSpan(track.clips, 'auto');
    const longestFileSeconds =
        readSecondsAtBeat({ beat: endBeat }) - readSecondsAtBeat({ beat: startBeat }) + AUTO_TAIL_SECONDS;
    return longestFileSeconds <= readLongestReadableBounceSeconds() ? { trackId: track.id, clip } : null;
}

function createBounceAction(clipId: string): NotificationAction | null {
    const projectId = getSettledProjectId();
    const offered = findReadableBounce(clipId);
    if (!projectId || !offered) {
        return null;
    }
    const { trackId, clip } = offered;
    return {
        label: 'Bounce to new track',
        isValid: () => {
            const live = findReadableBounce(clipId);
            return (
                getSettledProjectId() === projectId &&
                live?.trackId === trackId &&
                live.clip.audioBufferId === clip.audioBufferId &&
                live.clip.startBeat === clip.startBeat &&
                live.clip.endBeat === clip.endBeat
            );
        },
        execute: async () => {
            let committed = false;
            await executeUserAppAction(
                { type: 'bounceToNewTrack', payload: { trackId } },
                {
                    onCommitted: () => {
                        committed = true;
                    },
                }
            );
            return committed;
        },
        staleMessage: 'The clip or project has changed, so this bounce is no longer offered.',
        refusedMessage: 'The track was not bounced.',
        successMessage: 'Bounced to a new track. Detect on the new clip.',
        failureMessage: 'The bounce did not finish.',
    };
}

/**
 * What to offer for a clip whose source is too long to detect: the bounce, or else the longest part
 * the user can put on its own track and bounce.
 */
export function createTransientDetectionBounceOffer(
    clipId: string
): { action: NotificationAction } | { action: null; longestPartSeconds: number } {
    const action = createBounceAction(clipId);
    if (action) {
        return { action };
    }
    return { action: null, longestPartSeconds: readLongestReadableBounceSeconds() - AUTO_TAIL_SECONDS };
}
