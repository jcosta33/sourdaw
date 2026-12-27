import { type ReactElement } from 'react';

import { CheckCircle2, Flame, X } from 'lucide-react';

import { DawDialogSection } from '#/components/daw/DawDialogSection';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { type ExportMode } from './exportDialogDraft';
import { type ExportDialogSessionView } from './exportDialogSessionTypes';
import { getExportStatusDetail, getReadyExportLabel } from './exportDialogText';
import { type ExportDialogViewData } from './exportDialogViewData';

export const ExportStatusBody = ({
    exporting,
    progress,
    statusText,
    errorText,
    showExportError,
    browserExportUnavailable,
    readyLabel,
}: {
    exporting: boolean;
    progress: number;
    statusText: string;
    errorText: string;
    showExportError: boolean;
    browserExportUnavailable: boolean;
    readyLabel: string;
}): ReactElement => {
    if (exporting || progress === 100) {
        return (
            <Stack gap={1.5} className="animate-in fade-in duration-300">
                <Row align="end" justify="between" className="text-xs">
                    <span className={`font-medium ${progress === 100 ? 'text-accent-mint' : 'text-foreground'}`}>
                        {statusText}
                    </span>
                    <span className="font-mono text-caption text-text-tertiary">{progress.toFixed(0)}%</span>
                </Row>
                <div
                    className={`h-2 w-full overflow-hidden rounded-full daw-recess p-px ${FORCED_EDGE_CLASS_NAME}`}
                    role="progressbar"
                    aria-valuenow={Math.round(progress)}
                    aria-valuemin={0}
                    aria-valuemax={100}
                >
                    <div
                        className={`h-full rounded-full transition-colors duration-300 forced-colors:bg-[Highlight] ${
                            progress === 100 ? 'bg-state-success' : 'bg-lit'
                        }`}
                        style={{ width: `${progress}%` }}
                    />
                </div>
            </Stack>
        );
    }
    if (showExportError) {
        // A failure sets exporting=false and progress=0, so this branch is
        // the only place the failure status is ever visible — keep it beside
        // the error detail.
        return (
            <Stack gap={1} className="animate-in fade-in duration-300">
                <span className="text-xs font-medium text-state-danger">{statusText}</span>
                <Row className="rounded-lg border border-edge-sheet bg-state-danger/10 px-3 text-xs text-state-danger">
                    {errorText}
                </Row>
            </Stack>
        );
    }
    if (browserExportUnavailable) {
        return (
            <Stack justify="center" className="h-full text-center text-dense text-text-tertiary">
                Audio export unavailable
            </Stack>
        );
    }
    return (
        <Stack justify="center" className="h-full text-center text-dense text-text-tertiary">
            {readyLabel}
        </Stack>
    );
};

export const ExportDialogStatusSection = ({
    session,
    view,
}: {
    session: ExportDialogSessionView;
    view: ExportDialogViewData;
}): ReactElement => {
    const showExportError = !session.exporting && session.progress !== 100 && session.errorText !== '';
    const exportStatusDetail = getExportStatusDetail({
        exporting: session.exporting,
        progress: session.progress,
        statusText: session.statusText,
        errorShown: showExportError,
        browserExportUnavailable: view.browserExportUnavailable,
    });
    return (
        <DawDialogSection title="Export status" detail={exportStatusDetail}>
            <div className={showExportError || view.browserExportUnavailable ? 'min-h-10' : 'h-10'}>
                <ExportStatusBody
                    exporting={session.exporting}
                    progress={session.progress}
                    statusText={session.statusText}
                    errorText={session.errorText}
                    showExportError={showExportError}
                    browserExportUnavailable={view.browserExportUnavailable}
                    readyLabel={getReadyExportLabel()}
                />
            </div>
        </DawDialogSection>
    );
};

export const ToasterPatternsNotice = ({
    entries,
}: {
    entries: ExportDialogViewData['unbakedToasterPatterns'];
}): ReactElement => (
    <Stack gap={1.5}>
        {entries.map((entry) => (
            <Row
                key={`${entry.trackId}-${entry.deviceName}`}
                role="status"
                className="rounded-lg border border-edge-sheet bg-accent-amber/10 px-3 py-2 text-xs text-accent-amber"
            >
                Toaster &quot;{entry.deviceName}&quot; on &quot;{entry.trackName}&quot; has a sequencer pattern that is
                not in the arrangement. Use To timeline on the device to include it in the export.
            </Row>
        ))}
    </Stack>
);

export type ExportDialogFooterProps = {
    exporting: boolean;
    progress: number;
    browserExportUnavailable: boolean;
    browserExportDescriptionId: string | undefined;
    mode: ExportMode;
    formatsEmpty: boolean;
    exportActive: boolean;
    onCancel: () => void;
    onClose: () => void;
    onExport: () => void;
};

export const ExportDialogFooter = ({
    exporting,
    progress,
    browserExportUnavailable,
    browserExportDescriptionId,
    mode,
    formatsEmpty,
    exportActive,
    onCancel,
    onClose,
    onExport,
}: ExportDialogFooterProps): ReactElement => {
    if (exporting) {
        return (
            <Button variant="default" size="sm" onClick={onCancel}>
                <X className="size-3.5" />
                Cancel export
            </Button>
        );
    }
    if (progress === 100) {
        return (
            <Button variant="default" size="sm" onClick={onClose}>
                <CheckCircle2 className="mr-1 size-3.5" />
                Close
            </Button>
        );
    }
    return (
        <>
            <Button
                variant="ghost"
                size="sm"
                onClick={onClose}
                data-testid="export-cancel"
                className="text-muted-foreground hover:text-foreground"
            >
                Cancel
            </Button>
            <Button
                variant="primary"
                size="sm"
                onClick={onExport}
                data-testid="export-start"
                disabled={browserExportUnavailable || (mode !== 'render-to-clip' && formatsEmpty) || exportActive}
                aria-describedby={browserExportDescriptionId}
            >
                <Flame className="size-3.5" />
                {mode === 'render-to-clip' ? 'Render to clip' : `Export ${mode}`}
            </Button>
        </>
    );
};
