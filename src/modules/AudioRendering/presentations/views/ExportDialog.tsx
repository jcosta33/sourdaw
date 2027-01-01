import { type ReactElement, useEffect, useRef, useState } from 'react';

import { isExportActive } from '#/modules/AudioEngine/useCases';
import { refreshExternalPluginTails } from '#/modules/PluginHost/useCases';

import { loadExportSettings } from '../../useCases/loadExportSettings';

import { ExportDialogMessages } from './ExportDialogChrome';
import { ExportDialogLayout } from './ExportDialogLayout';
import { ExportDialogReadout } from './ExportDialogReadout';
import { ExportDialogSections } from './ExportDialogSections';
import {
    cancelExportDialogSession,
    clearTimers,
    closeExportDialogSession,
    endExportDialogSession,
    startExportDialogSession,
} from './exportDialogSession';
import { type ExportDialogSessionInput } from './exportDialogSessionTypes';
import { useExportDialogDraft } from './useExportDialogDraft';
import { useLoweredFilesNotice } from './useLoweredFilesNotice';

type ExportDialogProps = {
    open: boolean;
    onClose: () => void;
};

export const ExportDialog = ({ open, onClose }: ExportDialogProps): ReactElement => {
    const defaults = loadExportSettings();
    const draft = useExportDialogDraft(defaults, open);
    const view = draft.view;
    const [exporting, setExporting] = useState(false);
    const [progress, setProgress] = useState(0);
    const [statusText, setStatusText] = useState('');
    const [errorText, setErrorText] = useState('');
    const [fileName, setFileName] = useState('');
    const lowered = useLoweredFilesNotice(open);
    const openSessionRef = useRef(0);
    const openRef = useRef(open);
    const sessionTimersRef = useRef(new Set<ReturnType<typeof setTimeout>>());
    const cancelledRef = useRef(false);
    const commitStartedRef = useRef(false);
    const activeExportRef = useRef<{ session: number; cancellation: AbortController } | null>(null);
    openRef.current = open;
    useEffect(() => {
        if (open) {
            openSessionRef.current += 1;
            setExporting(false);
            setProgress(0);
            setStatusText('');
            setErrorText('');
            // A VST3 plugin never announces a revised tail, so the label would
            // keep the load-time figure; ask the instances when the dialog opens.
            void refreshExternalPluginTails();
            return () => {
                openSessionRef.current += 1;
                clearTimers(sessionTimersRef.current);
                endExportDialogSession({ commitStartedRef, activeExportRef, cancelledRef });
            };
        }
        return undefined;
    }, [open]);
    const setters = { setExporting, setProgress, setStatusText, setErrorText, setFileName };
    const createSessionInput = (): ExportDialogSessionInput => ({
        draft,
        rangeView: view,
        refs: { openSessionRef, openRef, sessionTimersRef, cancelledRef, commitStartedRef, activeExportRef },
        setters,
        browserExportUnavailable: view.browserExportUnavailable,
        lowered,
        onClose,
    });
    const handleCancel = (): void => cancelExportDialogSession(createSessionInput());
    const handleClose = (): void => closeExportDialogSession(createSessionInput());
    const handleExport = (): Promise<void> => startExportDialogSession(createSessionInput());
    const session = { exporting, progress, statusText, errorText, handleCancel, handleClose, handleExport };
    return (
        <ExportDialogLayout
            open={open}
            exporting={exporting}
            progress={progress}
            browserExportUnavailable={view.browserExportUnavailable}
            browserExportDescriptionId={view.browserExportDescriptionId}
            mode={draft.mode}
            formatsEmpty={draft.formats.size === 0}
            exportActive={isExportActive()}
            onCancel={handleCancel}
            onClose={handleClose}
            onExport={handleExport}
            readout={<ExportDialogReadout draft={draft} session={session} fileName={fileName} />}
            messages={<ExportDialogMessages detectedTail={draft.detectedTail} session={session} />}
        >
            <ExportDialogSections draft={draft} session={session} view={view} loweredNotice={lowered.notice} />
        </ExportDialogLayout>
    );
};
