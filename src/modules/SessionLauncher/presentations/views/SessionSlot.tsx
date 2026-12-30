import { type ReactElement } from 'react';

import { LED } from '#/components/daw/LED';
import { Button } from '#/components/ui/button';
import { ClipFace } from '#/modules/Arrangement/presentations/views';
import { cn } from '#/utils/Styles/cn';

import { toggleSessionSlot } from '../../useCases/sessionLaunch/toggleSessionSlot';

// The focus line is an outline, which the clip's face cannot paint over as it would an inset ring.
const CLIP_KEY_CLASS_NAME =
    'relative block h-10 w-[102px] rounded-[3px] focus-visible:ring-0 focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring focus-visible:outline-solid';

type SessionSlotProps = {
    trackId: string;
    trackName: string;
    sceneIndex: number;
    clip: { id: string; name: string } | undefined;
    launched: boolean;
};

export const SessionSlot = ({ trackId, trackName, sceneIndex, clip, launched }: SessionSlotProps): ReactElement => (
    <div className="pt-[3px] pl-0.5">
        {clip ? (
            <Button
                variant="bare"
                size="bare"
                type="button"
                className={cn(CLIP_KEY_CLASS_NAME, launched && 'daw-forced-on')}
                aria-label={`${trackName} scene ${sceneIndex + 1} - ${clip.name}`}
                aria-pressed={launched}
                onClick={() => toggleSessionSlot(trackId, sceneIndex)}
            >
                <ClipFace trackId={trackId} clipId={clip.id} marker={launched ? <LED on size="xs" /> : undefined} />
            </Button>
        ) : null}
    </div>
);
