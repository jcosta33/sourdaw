import { type ReactElement } from 'react';

import { LED } from '#/components/daw/LED';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { SESSION_SCENE_RAIL_WIDTH_PX } from '../helpers/sessionGridLayout';

type SessionSceneKeyProps = {
    sceneIndex: number;
    launched: boolean;
    onLaunch: () => void;
};

type SceneKeyLayout = {
    paddingClass: string;
    labelSizeClass: string;
    ledMarginClass: string;
};

function getSceneKeyLayout(sceneNumber: number): SceneKeyLayout {
    if (sceneNumber >= 100) {
        return { paddingClass: 'px-2', labelSizeClass: 'text-sm', ledMarginClass: 'mr-1' };
    }
    if (sceneNumber >= 10) {
        return { paddingClass: 'px-2.5', labelSizeClass: 'text-base', ledMarginClass: 'mr-1.5' };
    }
    return { paddingClass: 'px-3', labelSizeClass: 'text-xl', ledMarginClass: 'mr-[9px]' };
}

export const SessionSceneKey = ({ sceneIndex, launched, onLaunch }: SessionSceneKeyProps): ReactElement => {
    const sceneNumber = sceneIndex + 1;
    const { paddingClass, labelSizeClass, ledMarginClass } = getSceneKeyLayout(sceneNumber);

    return (
        <div className="h-11 pt-[3px]">
            <Button
                size="bare"
                type="button"
                // The rail never leaves the left edge, so the scroller's left padding must not move it on focus.
                className={cn('h-10 w-[74px] justify-start gap-0 rounded-sm', paddingClass)}
                style={{ scrollMarginLeft: -SESSION_SCENE_RAIL_WIDTH_PX }}
                aria-label={`Launch scene ${sceneNumber}`}
                aria-pressed={launched || undefined}
                onClick={onLaunch}
            >
                <b className={cn('min-w-0 flex-1 text-left leading-6 tabular-nums', labelSizeClass)}>{sceneNumber}</b>
                {launched ? <LED on size="xs" className={cn('shrink-0', ledMarginClass)} /> : null}
                <svg aria-hidden="true" viewBox="0 0 10 10" className="size-3 shrink-0 fill-current">
                    <path d="M2 .8 9.4 5 2 9.2Z" />
                </svg>
            </Button>
        </div>
    );
};
