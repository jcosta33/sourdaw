import { type ReactElement } from 'react';

import { CheckCircle2, Flame, X } from 'lucide-react';

import { DawDialogSection } from '#/components/daw/DawDialogSection';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { type ExportMode } from './exportDialogDraft';
import { type ExportDialogSessionView } from './exportDialogSessionTypes';
import {
    BROWSER_EXPORT_UNAVAILABLE_DESCRIPTION,
    BROWSER_EXPORT_UNAVAILABLE_HEADING,
    BROWSER_EXPORT_UNAVAILABLE_ID,
    getExportStatusDetail,
    getReadyExportLabel,
} from './exportDialogText';
import { type ExportDialogViewData } from './exportDialogViewData';

export const BrowserExportUnavailableNotice = ({ unavailable }: { unavailable: boolean }): ReactElement => (
    <Stack
        id={BROWSER_EXPORT_UNAVAILABLE_ID}
        gap={1}
        role="status"
        aria-live="polite"
        aria-atomic="true"
        shrink={false}
        className={unavailable ? 'animate-in fade-in duration-300' : 'sr-only'}
    >
        {unavailable ? (
            <>
                <span className="text-xs font-medium text-amber-300">{BROWSER_EXPORT_UNAVAILABLE_HEADING}</span>
                <Row className="rounded-lg border border-amber-900/30 bg-amber-950/20 px-3 text-xs text-amber-300">
                    {BROWSER_EXPORT_UNAVAILABLE_DESCRIPTION}
                </Row>
            </>
        ) : null}
    </Stack>
);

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
                    <span className={`font-medium ${progress === 100 ? 'text-green-400' : 'text-orange-400'}`}>
                        {statusText}
                    </span>
                    <span className="font-mono text-[10px] text-orange-500/50">{progress.toFixed(0)}%</span>
                </Row>
                <div
                    className="h-2 w-full overflow-hidden rounded-full border border-border-hairline bg-surface-well shadow-inner"
                    role="progressbar"
                    aria-valuenow={Math.round(progress)}
                    aria-valuemin={0}
                    aria-valuemax={100}
                >
                    <div
                        className={`h-full rounded-full transition-all duration-300 ease-out ${
                            progress === 100
                                ? 'bg-green-500 shadow-[0_0_10px_rgba(34,197,94,0.4)]'
                                : 'bg-gradient-to-r from-amber-600 to-orange-400 shadow-[0_0_12px_rgba(251,146,60,0.6)]'
                        }`}
                        style={{ width: `${progress}%` }}
                    >
                        {progress < 100 ? (
                            <div className="absolute inset-0 w-[30%] animate-[shimmer_1.5s_infinite] bg-[linear-gradient(90deg,transparent_0%,rgba(255,255,255,0.4)_50%,transparent_100%)]" />
                        ) : null}
                    </div>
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
                <span className="text-xs font-medium text-red-400">{statusText}</span>
                <Row className="rounded-lg border border-red-900/30 bg-red-950/20 px-3 text-xs text-red-400">
                    {errorText}
                </Row>
            </Stack>
        );
    }
    if (browserExportUnavailable) {
        return (
            <Stack
                justify="center"
                className="h-full text-center text-dense uppercase tracking-widest text-muted-foreground"
            >
                Audio export unavailable
            </Stack>
        );
    }
    return (
        <Stack
            justify="center"
            className="h-full text-center text-dense uppercase tracking-widest text-muted-foreground"
        >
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
        errorShown: showExportError,
        browserExportUnavailable: view.browserExportUnavailable,
    });
    return (
        <DawDialogSection tone="warm" title="Export status" detail={exportStatusDetail}>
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
                className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-300"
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
            <Button
                variant="destructive"
                size="sm"
                onClick={onCancel}
                className="border border-red-900/50 bg-red-950 text-red-400 hover:bg-red-900 hover:text-red-200"
            >
                <X className="mr-1 size-3.5" />
                Cancel export
            </Button>
        );
    }
    if (progress === 100) {
        return (
            <Button
                variant="outline"
                size="sm"
                onClick={onClose}
                className="border-green-900/50 text-green-400 hover:bg-green-950/30 hover:text-green-300"
            >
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
                className="shadow-[0_0_15px_rgba(234,88,12,0.3)] transition-all hover:shadow-[0_0_20px_rgba(249,115,22,0.5)]"
            >
                <Flame className="mr-1.5 size-3.5 opacity-80" />
                {mode === 'render-to-clip' ? 'Render to clip' : `Export ${mode}`}
            </Button>
        </>
    );
};
