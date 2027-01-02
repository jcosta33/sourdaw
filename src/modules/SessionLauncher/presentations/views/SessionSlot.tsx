import { type ReactElement } from 'react';

import { LED } from '#/components/daw/LED';
import { Button } from '#/components/ui/button';
import { ClipFace } from '#/modules/Arrangement/presentations/views';
import { cn } from '#/utils/Styles/cn';

import { toggleSessionSlot } from '../../useCases/sessionLaunch/toggleSessionSlot';

// The focus line is an outline, which the clip's face cannot paint over as it would an inset ring.
const CLIP_KEY_CLASS_NAME =
    'relative block h-10 w-[102px] rounded-[3px] focus-visible:ring-0 focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-ring focus-visible:outline-solid';
// A layer over the face, drawn on `before` because the key's `after` is its forced-colours on mark.
const HOVER_EDGE_CLASS_NAME =
    "before:pointer-events-none before:absolute before:inset-0 before:rounded-[inherit] before:content-[''] hover:before:inset-ring-1 hover:before:inset-ring-foreground/30";

type SessionSlotProps = {
    trackId: string;
    trackName: string;
    sceneIndex: number;
    clip: { id: string; name: string } | undefined;
    launched: boolean;
    onSlotFocus?: (slot: HTMLButtonElement) => void;
};

export const SessionSlot = ({
    trackId,
    trackName,
    sceneIndex,
    clip,
    launched,
    onSlotFocus,
}: SessionSlotProps): ReactElement => (
    <div className="pt-[3px] pl-0.5">
        {clip ? (
            <Button
                variant="bare"
                size="bare"
                type="button"
                className={cn(CLIP_KEY_CLASS_NAME, HOVER_EDGE_CLASS_NAME, launched && 'daw-forced-on')}
                aria-label={`${trackName} scene ${sceneIndex + 1} - ${clip.name}`}
                aria-pressed={launched}
                onClick={() => toggleSessionSlot(trackId, clip.id)}
                onFocus={onSlotFocus ? (event) => onSlotFocus(event.currentTarget) : undefined}
            >
                <ClipFace trackId={trackId} clipId={clip.id} marker={launched ? <LED on size="xs" /> : undefined} />
            </Button>
        ) : null}
    </div>
);
