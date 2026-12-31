import { type ComponentProps, Fragment, type ReactElement, useId, useState } from 'react';

import { type SampleFitText } from '../../models/SamplePlayerText';

import { SamplePlayerControls } from './SamplePlayerControls';
import { SamplePlayerScreen } from './SamplePlayerScreen';
import { SOURCE_BPM_PROMPT, SOURCE_BPM_SHORT_PROMPT } from './sourceBpmStatus';

type FitLineProps = {
    fit: SampleFitText;
    /** Set while the source BPM cannot be used; screen readers get it in full. */
    sourceBpmProblem: string | undefined;
};

function FitLine({ fit, sourceBpmProblem }: FitLineProps): ReactElement {
    if (sourceBpmProblem !== undefined) {
        return (
            <span aria-hidden="true" title={SOURCE_BPM_SHORT_PROMPT}>
                {SOURCE_BPM_SHORT_PROMPT}
            </span>
        );
    }
    const separator = fit.key && fit.tempo ? ', ' : '';
    // The line truncates and drops words in a narrow player, so its title keeps them all.
    const wholeText = `${fit.key ?? ''}${fit.keyRest ?? ''}${separator}${fit.tempo ?? ''}`;

    return (
        <span title={wholeText}>
            {fit.key}
            <span className="hidden @min-[296px]:inline">{fit.keyRest}</span>
            {separator}
            {fit.tempo}
        </span>
    );
}

/**
 * Refused text is never committed, so the player has to remember to ask for a BPM itself, until the editor
 * reopens or the player moves to another sample.
 */
function useRejectedSourceBpm(
    sampleId: string,
    committedProblem: string | undefined
): { problem: string | undefined; onRejectedChange: (rejected: boolean) => void } {
    const [rejectedSampleId, setRejectedSampleId] = useState<string | null>(null);
    if (rejectedSampleId !== null && rejectedSampleId !== sampleId) {
        setRejectedSampleId(null);
    }
    const onRejectedChange = (rejected: boolean): void => {
        if (rejected) {
            setRejectedSampleId(sampleId);
        } else {
            setRejectedSampleId(null);
        }
    };
    if (rejectedSampleId === sampleId) {
        return { problem: committedProblem ?? SOURCE_BPM_PROMPT, onRejectedChange };
    }
    return { problem: committedProblem, onRejectedChange };
}

type LibrarySamplePlayerProps = FitLineProps & {
    screen: Omit<ComponentProps<typeof SamplePlayerScreen>, 'sourceBpmDescribedBy' | 'onSourceBpmRejectedChange'>;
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
    sourceBpmProblem: committedProblem,
    cueNotice,
    onFocus,
}: LibrarySamplePlayerProps): ReactElement {
    const problemId = useId();
    const { problem: sourceBpmProblem, onRejectedChange } = useRejectedSourceBpm(screen.sample.id, committedProblem);
    const lineHasWords =
        cueNotice !== undefined || sourceBpmProblem !== undefined || fit.key !== undefined || fit.tempo !== undefined;
    let shownProblemId: string | undefined;
    if (sourceBpmProblem !== undefined) {
        shownProblemId = problemId;
    }
    // A source BPM problem keeps the visible line, and the Cue words are then only spoken.
    const showsFitLine = cueNotice === undefined || sourceBpmProblem !== undefined;

    return (
        <div
            role="group"
            aria-label={`Player, ${screen.sample.name}`}
            className="@container flex shrink-0 flex-col gap-2 px-px pt-2"
            onFocus={onFocus}
        >
            <SamplePlayerScreen
                {...screen}
                onSourceBpmRejectedChange={onRejectedChange}
                sourceBpmDescribedBy={shownProblemId}
            />
            {/* With no words it takes no room, but stays mounted so a later notice is announced. */}
            <p className={lineHasWords ? 'h-4 truncate px-1 text-xs leading-4 text-foreground' : 'sr-only'}>
                <span role="status">
                    {cueNotice === undefined ? null : (
                        // A live region speaks what is inserted, so each turn inserts the words anew.
                        <Fragment key={cueNotice.turn}>
                            {showsFitLine ? null : <span aria-hidden="true">Cue is unavailable</span>}
                            <span className="sr-only">{cueNotice.words}</span>
                        </Fragment>
                    )}
                </span>
                {showsFitLine ? <FitLine fit={fit} sourceBpmProblem={sourceBpmProblem} /> : null}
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
