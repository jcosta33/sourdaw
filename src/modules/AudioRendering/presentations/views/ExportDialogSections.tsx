import { type ReactElement, useId } from 'react';

import { Stack } from '#/components/layout';

import { ExportDialogStatusSection, ToasterPatternsNotice } from './ExportDialogChrome';
import { DeliveryTargetsSection, FormatsSection, LoudnessReportsSection } from './ExportDialogDeliverySections';
import { DEFAULT_EXPORT_TAIL_SECONDS } from './exportDialogDraft';
import { FidelitySection } from './ExportDialogFidelitySection';
import { ExportDialogRangeRow } from './ExportDialogRangeRow';
import { type ExportDialogSessionView } from './exportDialogSessionTypes';
import { ExportTailNotice } from './ExportDialogTailLabel';
import { resolveTailNotice } from './exportDialogText';
import { ExportTypeSection, TargetTrackSection } from './ExportDialogTypeSections';
import { type ExportDialogViewData } from './exportDialogViewData';
import { LoweredFilesNotice } from './LoweredFilesNotice';
import { useDetectedTail } from './useDetectedTail';
import { type ExportDialogDraftModel } from './useExportDialogDraft';

export type ExportDialogSectionsProps = {
    draft: ExportDialogDraftModel;
    session: ExportDialogSessionView;
    view: ExportDialogViewData;
    loweredNotice: Parameters<typeof LoweredFilesNotice>[0];
};

/** Delivery targets beside ingredients, stacked once the window is too narrow for both. */
const ExportDialogColumns = ({ draft, exporting }: { draft: ExportDialogDraftModel; exporting: boolean }) => (
    <div className="mt-2 grid shrink-0 grid-cols-1 items-start gap-x-5 gap-y-4 @min-[732px]:grid-cols-[216px_minmax(0,1fr)]">
        <Stack gap={4}>
            <DeliveryTargetsSection draft={draft} exporting={exporting} />
            <LoudnessReportsSection draft={draft} exporting={exporting} />
        </Stack>
        <Stack gap={4} className="min-w-0">
            <FormatsSection draft={draft} exporting={exporting} />
            <FidelitySection draft={draft} exporting={exporting} />
        </Stack>
    </div>
);

export const ExportDialogSections = ({
    draft,
    session,
    view,
    loweredNotice,
}: ExportDialogSectionsProps): ReactElement => {
    const tailNoticeId = useId();
    const detectedTail = useDetectedTail({
        enabled: draft.autoTail,
        honorMuted: draft.mode !== 'stems',
        tracks: view.tracks,
        soloMode: view.soloMode,
        automationLanes: view.automationLanes,
    });
    const tailNotice = resolveTailNotice(detectedTail, DEFAULT_EXPORT_TAIL_SECONDS);

    return (
        <>
            <ExportTypeSection draft={draft} exporting={session.exporting} />
            <ExportDialogRangeRow
                draft={draft}
                view={view}
                exporting={session.exporting}
                detectedTail={detectedTail}
                noticeId={tailNotice ? tailNoticeId : undefined}
            />
            {tailNotice ? <ExportTailNotice id={tailNoticeId} notice={tailNotice} /> : null}
            {draft.mode === 'render-to-clip' ? (
                <TargetTrackSection draft={draft} view={view} exporting={session.exporting} />
            ) : (
                <ExportDialogColumns draft={draft} exporting={session.exporting} />
            )}
            <ExportDialogStatusSection session={session} view={view} />
            <LoweredFilesNotice {...loweredNotice} />
            {view.unbakedToasterPatterns.length > 0 ? (
                <ToasterPatternsNotice entries={view.unbakedToasterPatterns} />
            ) : null}
        </>
    );
};
