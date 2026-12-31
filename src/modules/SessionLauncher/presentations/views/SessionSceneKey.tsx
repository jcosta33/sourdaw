import { type ReactElement } from 'react';

import { LED } from '#/components/daw/LED';
import { Button } from '#/components/ui/button';

type SessionSceneKeyProps = {
    sceneIndex: number;
    launched: boolean;
    onLaunch: () => void;
};

export const SessionSceneKey = ({ sceneIndex, launched, onLaunch }: SessionSceneKeyProps): ReactElement => (
    <div className="h-11 pt-[3px]">
        <Button
            size="bare"
            type="button"
            // The rail never leaves the left edge, so the scroller's left padding must not move it on focus.
            className="h-10 w-[74px] scroll-ml-[-81px] justify-start gap-0 rounded-sm px-3"
            aria-label={`Launch scene ${sceneIndex + 1}`}
            aria-pressed={launched || undefined}
            onClick={onLaunch}
        >
            <b className="flex-1 text-left text-xl leading-6">{sceneIndex + 1}</b>
            {launched ? <LED on size="xs" className="mr-[9px]" /> : null}
            <svg aria-hidden="true" viewBox="0 0 10 10" className="size-3 fill-current">
                <path d="M2 .8 9.4 5 2 9.2Z" />
            </svg>
        </Button>
    </div>
);
