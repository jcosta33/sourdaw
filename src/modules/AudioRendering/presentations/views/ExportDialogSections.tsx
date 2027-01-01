import { type ReactElement } from 'react';

import { ToasterPatternsNotice } from './ExportDialogChrome';
import { DeliveryTargetsSection } from './ExportDialogDeliverySections';
import { DEFAULT_EXPORT_TAIL_SECONDS } from './exportDialogDraft';
import { IngredientsSection } from './ExportDialogIngredientsSection';
import { ExportDialogRangeRow } from './ExportDialogRangeRow';
import { type ExportDialogSessionView } from './exportDialogSessionTypes';
import { ExportDialogSongPicture } from './ExportDialogSongPicture';
import { resolveTailNotice } from './exportDialogText';
import { ExportTypeSection, TargetTrackSection } from './ExportDialogTypeSections';
import { type ExportDialogViewData } from './exportDialogViewData';
import { LoweredFilesNotice } from './LoweredFilesNotice';
import { type ExportDialogDraftModel } from './useExportDialogDraft';

export type ExportDialogSectionsProps = {
    draft: ExportDialogDraftModel;
    session: ExportDialogSessionView;
    view: ExportDialogViewData;
    loweredNotice: Parameters<typeof LoweredFilesNotice>[0];
};

/** Delivery targets beside the formats and their settings, stacked once the window is too narrow for both. */
const ExportDialogColumns = ({ draft, exporting }: { draft: ExportDialogDraftModel; exporting: boolean }) => (
    <div className="mt-2 grid shrink-0 grid-cols-1 items-start gap-x-5 gap-y-4 @min-[732px]:grid-cols-[216px_minmax(0,1fr)]">
        <DeliveryTargetsSection draft={draft} exporting={exporting} />
        <IngredientsSection draft={draft} exporting={exporting} />
    </div>
);

export const ExportDialogSections = ({
    draft,
    session,
    view,
    loweredNotice,
}: ExportDialogSectionsProps): ReactElement => {
    const detectedTail = draft.detectedTail;
    const tailNotice = resolveTailNotice(detectedTail, DEFAULT_EXPORT_TAIL_SECONDS);

    return (
        <>
            <ExportTypeSection draft={draft} exporting={session.exporting} />
            <ExportDialogSongPicture draft={draft} view={view} detectedTail={detectedTail} />
            <ExportDialogRangeRow
                draft={draft}
                view={view}
                exporting={session.exporting}
                detectedTail={detectedTail}
                tailNotice={tailNotice}
            />
            {draft.mode === 'render-to-clip' ? (
                <TargetTrackSection draft={draft} view={view} exporting={session.exporting} />
            ) : (
                <ExportDialogColumns draft={draft} exporting={session.exporting} />
            )}
            <LoweredFilesNotice {...loweredNotice} />
            {view.unbakedToasterPatterns.length > 0 ? (
                <ToasterPatternsNotice entries={view.unbakedToasterPatterns} />
            ) : null}
        </>
    );
};
