import { type ReactElement } from 'react';

import { ExportDialogStatusSection, ToasterPatternsNotice } from './ExportDialogChrome';
import { DeliveryTargetsSection, FormatsSection, LoudnessReportsSection } from './ExportDialogDeliverySections';
import { FidelitySection } from './ExportDialogFidelitySection';
import { type ExportDialogSessionView } from './exportDialogSessionTypes';
import { ExportTypeSection, RenderRangeSection, TailSection, TargetTrackSection } from './ExportDialogTypeSections';
import { type ExportDialogViewData } from './exportDialogViewData';
import { LoweredFilesNotice } from './LoweredFilesNotice';
import { type ExportDialogDraftModel } from './useExportDialogDraft';

export type ExportDialogSectionsProps = {
    draft: ExportDialogDraftModel;
    session: ExportDialogSessionView;
    view: ExportDialogViewData;
    loweredNotice: Parameters<typeof LoweredFilesNotice>[0];
};

const ExportDialogSetupSections = ({ draft, session, view }: ExportDialogSectionsProps): ReactElement => (
    <>
        <ExportTypeSection draft={draft} exporting={session.exporting} />
        <RenderRangeSection draft={draft} view={view} exporting={session.exporting} />
        <TailSection draft={draft} view={view} exporting={session.exporting} />
        {draft.mode === 'render-to-clip' ? (
            <TargetTrackSection draft={draft} view={view} exporting={session.exporting} />
        ) : null}
    </>
);

const ExportDialogDeliverySections = ({ draft, session }: ExportDialogSectionsProps): ReactElement | null => {
    if (draft.mode === 'render-to-clip') {
        return null;
    }
    return (
        <>
            <DeliveryTargetsSection draft={draft} exporting={session.exporting} />
            <LoudnessReportsSection draft={draft} exporting={session.exporting} />
            <FormatsSection draft={draft} exporting={session.exporting} />
            <FidelitySection draft={draft} exporting={session.exporting} />
        </>
    );
};

export const ExportDialogSections = ({
    draft,
    session,
    view,
    loweredNotice,
}: ExportDialogSectionsProps): ReactElement => (
    <>
        <ExportDialogSetupSections draft={draft} session={session} view={view} loweredNotice={loweredNotice} />
        <ExportDialogDeliverySections draft={draft} session={session} view={view} loweredNotice={loweredNotice} />
        <ExportDialogStatusSection session={session} view={view} />
        <LoweredFilesNotice {...loweredNotice} />
        {view.unbakedToasterPatterns.length > 0 ? (
            <ToasterPatternsNotice entries={view.unbakedToasterPatterns} />
        ) : null}
    </>
);
