import { type ReactElement, type ReactNode } from 'react';

import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { clampManualTailSeconds, readExportAudioContext, resolveAutoTailSeconds } from './exportDialogDraft';
import { type ExportDialogSessionView } from './exportDialogSessionTypes';
import { type ExportFact, describeExportFiles, describeExportPlace } from './exportDialogSummary';
import { chosenTargetDrafts } from './exportDialogTargets';
import { formatRangeLength } from './exportDialogText';
import { type ExportDialogDraftModel } from './useExportDialogDraft';
import { useExportRange } from './useProjectRangeSeconds';

/** The screen beside the foot's keys. It takes a line of its own once the keys no longer fit beside it. */
const Screen = ({ label, children }: { label: string; children: ReactNode }): ReactElement => (
    <div role="group" aria-label={label} className="@container min-w-0 flex-[1_1_400px] rounded-sm daw-screen">
        {children}
    </div>
);

const Fact = ({ fact, className }: { fact: ExportFact; className?: string }): ReactElement => (
    <div className={cn('min-w-0', className)}>
        <p className="text-sm leading-[19px] text-screen-lit">{fact.title}</p>
        <p className="text-caption leading-[15px] text-screen-label">{fact.detail}</p>
    </div>
);

const Figure = ({ value, unit, caption }: { value: string; unit?: string; caption: string }): ReactElement => (
    <div>
        <p className="text-[28px] leading-8 font-light whitespace-nowrap text-screen-lit">
            {value}
            {unit ? <span className="ml-1 text-sm font-normal">{unit}</span> : null}
        </p>
        <p className="text-caption leading-[15px] text-screen-label">{caption}</p>
    </div>
);

type ReadyProps = {
    draft: ExportDialogDraftModel;
    startBeat: number;
};

const describeClipTrack = ({ view, renderTargetTrackId }: ExportDialogDraftModel): ExportFact => {
    const detail = 'In this project';
    if (renderTargetTrackId === 'new') {
        return { title: 'New audio track', detail };
    }
    const track = view.audioTracks.find((candidate) => candidate.id === renderTargetTrackId);
    if (!track) {
        return { title: 'Missing track', detail: 'It no longer exists' };
    }
    return { title: track.name || track.id, detail };
};

const describeClip = ({ draft, startBeat }: ReadyProps): { what: ExportFact; where: ExportFact } => ({
    what: { title: 'Audio clip', detail: `Placed at beat ${startBeat.toFixed(2)}` },
    where: describeClipTrack(draft),
});

const describeReady = ({ draft, startBeat }: ReadyProps): { what: ExportFact; where: ExportFact } => {
    const { mode } = draft;
    if (mode === 'render-to-clip') {
        return describeClip({ draft, startBeat });
    }
    const sourceSampleRate = readExportAudioContext()?.sampleRate;
    const targets = chosenTargetDrafts({
        selectedTargetIds: draft.selectedTargetIds,
        customDraft: draft.customDraft,
        targetDrafts: draft.targetDrafts,
        podcastMetadata: draft.podcastMetadata,
        deliveryPresets: draft.deliveryPresets,
        sourceSampleRate,
    });
    return {
        what: describeExportFiles({ mode, targets, sourceSampleRate }),
        where: describeExportPlace({
            mode,
            targets,
            browserExportUnavailable: draft.view.browserExportUnavailable,
        }),
    };
};

/** What the export will be: how long, which files, and where they go. */
const ReadyReadout = ({ draft }: { draft: ExportDialogDraftModel }): ReactElement => {
    const { startBeat, seconds } = useExportRange({ view: draft.view, mode: draft.mode, range: draft.range });
    let tailSeconds = clampManualTailSeconds(draft.tailSeconds);
    if (draft.detectedTail) {
        tailSeconds = resolveAutoTailSeconds(draft.detectedTail);
    }
    const { what, where } = describeReady({ draft, startBeat });

    return (
        <Screen label="Export summary">
            <div className="grid min-h-16 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-[18px] gap-y-1 px-4 py-2 @min-[440px]:grid-cols-[112px_minmax(0,1fr)_118px]">
                <Figure value={formatRangeLength(seconds + tailSeconds)} caption="Length with tail" />
                <Fact fact={what} />
                <Fact fact={where} className="col-start-2 @min-[440px]:col-start-auto" />
            </div>
        </Screen>
    );
};

const ProgressBar = ({ progress }: { progress: number }): ReactElement => (
    <div
        className={`mt-[9px] h-2 w-full bg-[repeating-linear-gradient(90deg,var(--color-screen-grid)_0_2px,transparent_2px_4px)] ${FORCED_EDGE_CLASS_NAME}`}
        role="progressbar"
        aria-label="Export progress"
        aria-valuenow={Math.round(progress)}
        aria-valuemin={0}
        aria-valuemax={100}
    >
        <div
            className="h-full bg-[repeating-linear-gradient(90deg,var(--color-screen-lit)_0_2px,transparent_2px_4px)] forced-colors:bg-[Highlight] forced-colors:bg-none"
            style={{ width: `${progress}%` }}
        />
    </div>
);

type RunProps = { progress: number; statusText: string; fileName: string };

/** How far the export is: the step it is on, and the file when its name is known. */
const RunReadout = ({ progress, statusText, fileName }: RunProps): ReactElement => (
    <Screen label="Export progress">
        <div className="grid min-h-16 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-[18px] px-4 py-2 @min-[440px]:grid-cols-[112px_minmax(0,1fr)]">
            <Figure value={progress.toFixed(0)} unit="%" caption={progress === 100 ? 'Finished' : 'of the export'} />
            <div className="min-w-0">
                <div role="status" className="flex items-baseline justify-between gap-3">
                    <p className="min-w-0 text-sm leading-[19px] break-words text-screen-lit">{statusText}</p>
                    {fileName ? (
                        <p
                            title={fileName}
                            className="min-w-[8ch] flex-1 truncate text-right text-caption leading-[15px] text-screen-label"
                        >
                            {fileName}
                        </p>
                    ) : null}
                </div>
                <ProgressBar progress={progress} />
            </div>
        </div>
    </Screen>
);

export const ExportDialogReadout = ({
    draft,
    session,
    fileName,
}: {
    draft: ExportDialogDraftModel;
    session: ExportDialogSessionView;
    fileName: string;
}): ReactElement => {
    if (session.exporting || session.progress === 100) {
        return <RunReadout progress={session.progress} statusText={session.statusText} fileName={fileName} />;
    }
    return <ReadyReadout draft={draft} />;
};
