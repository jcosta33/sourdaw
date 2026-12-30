import { type ComponentProps, type ReactElement, useId } from 'react';

import { type SampleFitText } from '../../models/SamplePlayerText';

import { SamplePlayerControls } from './SamplePlayerControls';
import { SamplePlayerScreen } from './SamplePlayerScreen';

type FitLineProps = {
    fit: SampleFitText;
    /** Set while Sync cannot run for want of a source BPM; screen readers get it in full. */
    sourceBpmProblem: string | undefined;
};

function FitLine({ fit, sourceBpmProblem }: FitLineProps): ReactElement {
    if (sourceBpmProblem !== undefined) {
        return <span aria-hidden="true">Enter a source BPM, 20 to 400</span>;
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
    controls: ComponentProps<typeof SamplePlayerControls>;
    cueNotice: string | undefined;
};

export function LibrarySamplePlayer({
    screen,
    controls,
    fit,
    sourceBpmProblem,
    cueNotice,
}: LibrarySamplePlayerProps): ReactElement {
    const problemId = useId();
    const lineHasWords =
        cueNotice !== undefined || sourceBpmProblem !== undefined || fit.key !== undefined || fit.tempo !== undefined;

    return (
        <div
            role="group"
            aria-label={`Player, ${screen.sample.name}`}
            className="@container flex shrink-0 flex-col gap-2 px-1 pt-2"
        >
            <SamplePlayerScreen
                {...screen}
                sourceBpmDescribedBy={sourceBpmProblem === undefined ? undefined : problemId}
            />
            {/* With no words it takes no room, but stays mounted so a later notice is announced. */}
            <p className={lineHasWords ? 'h-4 truncate px-1 text-xs leading-4 text-foreground' : 'sr-only'}>
                <span role="status">{cueNotice}</span>
                {cueNotice === undefined ? <FitLine fit={fit} sourceBpmProblem={sourceBpmProblem} /> : null}
                {sourceBpmProblem === undefined ? null : (
                    <span id={problemId} className="sr-only">
                        {sourceBpmProblem}
                    </span>
                )}
            </p>
            <SamplePlayerControls {...controls} />
        </div>
    );
}
