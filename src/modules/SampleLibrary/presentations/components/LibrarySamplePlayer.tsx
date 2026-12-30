import { type ComponentProps, Fragment, type ReactElement, useId } from 'react';

import { type SampleFitText } from '../../models/SamplePlayerText';

import { SamplePlayerControls } from './SamplePlayerControls';
import { SamplePlayerScreen } from './SamplePlayerScreen';
import { SOURCE_BPM_SHORT_PROMPT } from './sourceBpmStatus';

type FitLineProps = {
    fit: SampleFitText;
    /** Set while the source BPM cannot be used; screen readers get it in full. */
    sourceBpmProblem: string | undefined;
};

function FitLine({ fit, sourceBpmProblem }: FitLineProps): ReactElement {
    if (sourceBpmProblem !== undefined) {
        return <span aria-hidden="true">{SOURCE_BPM_SHORT_PROMPT}</span>;
    }
    return (
        <>
            {fit.key}
            <span className="hidden @min-[296px]:inline">{fit.keyRest}</span>
            {fit.key && fit.tempo ? ', ' : null}
            {fit.tempo}
        </>
    );
}

type LibrarySamplePlayerProps = FitLineProps & {
    screen: Omit<ComponentProps<typeof SamplePlayerScreen>, 'sourceBpmDescribedBy'>;
    controls: Omit<ComponentProps<typeof SamplePlayerControls>, 'sourceBpmProblemId'>;
    /** Why the chosen Cue cannot be used, while the line has to say so; a new turn says it again. */
    cueNotice: { words: string; turn: number } | undefined;
    /** Focus has entered the player or moved within it. */
    onFocus: () => void;
};

export function LibrarySamplePlayer({
    screen,
    controls,
    fit,
    sourceBpmProblem,
    cueNotice,
    onFocus,
}: LibrarySamplePlayerProps): ReactElement {
    const problemId = useId();
    const lineHasWords =
        cueNotice !== undefined || sourceBpmProblem !== undefined || fit.key !== undefined || fit.tempo !== undefined;
    let shownProblemId: string | undefined;
    if (sourceBpmProblem !== undefined) {
        shownProblemId = problemId;
    }

    return (
        <div
            role="group"
            aria-label={`Player, ${screen.sample.name}`}
            className="@container flex shrink-0 flex-col gap-2 px-1 pt-2"
            onFocus={onFocus}
        >
            <SamplePlayerScreen {...screen} sourceBpmDescribedBy={shownProblemId} />
            {/* With no words it takes no room, but stays mounted so a later notice is announced. */}
            <p className={lineHasWords ? 'h-4 truncate px-1 text-xs leading-4 text-foreground' : 'sr-only'}>
                <span role="status">
                    {cueNotice === undefined ? null : (
                        // A live region speaks what is inserted, so each turn inserts the words anew.
                        <Fragment key={cueNotice.turn}>
                            <span aria-hidden="true">Cue is unavailable</span>
                            <span className="sr-only">{cueNotice.words}</span>
                        </Fragment>
                    )}
                </span>
                {cueNotice === undefined ? <FitLine fit={fit} sourceBpmProblem={sourceBpmProblem} /> : null}
                {sourceBpmProblem === undefined ? null : (
                    <span id={problemId} className="sr-only">
                        {sourceBpmProblem}
                    </span>
                )}
            </p>
            <SamplePlayerControls {...controls} sourceBpmProblemId={shownProblemId} />
        </div>
    );
}
