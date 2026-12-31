import { type ReactElement } from 'react';

import { Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { DEFAULT_EXPORT_TAIL_SECONDS, type ExportMode } from './exportDialogDraft';
import { ExportMessage } from './ExportDialogMessage';
import { type ExportDialogSessionView } from './exportDialogSessionTypes';
import { ExportTailNotice } from './ExportDialogTailLabel';
import { resolveTailNotice, TAIL_NOTICE_ID } from './exportDialogText';
import { type ExportDialogViewData } from './exportDialogViewData';
import { type DetectedTail } from './useDetectedTail';

/** What the foot's figures need said about them: that the tail is capped, and why the last export stopped. */
export const ExportDialogMessages = ({
    detectedTail,
    session,
}: {
    detectedTail: DetectedTail | null;
    session: ExportDialogSessionView;
}): ReactElement => {
    const tailNotice = resolveTailNotice(detectedTail, DEFAULT_EXPORT_TAIL_SECONDS);
    return (
        <>
            {tailNotice?.clamped ? (
                <div className="shrink-0 px-6 pb-4">
                    <ExportTailNotice id={TAIL_NOTICE_ID} text={tailNotice.text} />
                </div>
            ) : null}
            <ExportErrorMessage session={session} />
        </>
    );
};

/** Why the last export stopped. A failure leaves the dialog ready again, so this is where it stays visible. */
const ExportErrorMessage = ({ session }: { session: ExportDialogSessionView }): ReactElement | null => {
    const shown = !session.exporting && session.progress !== 100 && session.errorText !== '';
    if (!shown) {
        return null;
    }
    return (
        <div
            role="alert"
            className="max-h-[min(8rem,25dvh)] shrink-0 animate-in overflow-y-auto px-6 pb-4 duration-300 fade-in"
        >
            <ExportMessage tone="error">
                {session.statusText ? <p className="text-state-danger">{session.statusText}</p> : null}
                <p className="break-words">{session.errorText}</p>
            </ExportMessage>
        </div>
    );
};

export const ToasterPatternsNotice = ({
    entries,
}: {
    entries: ExportDialogViewData['unbakedToasterPatterns'];
}): ReactElement => (
    <Stack gap={1.5} shrink={false}>
        {entries.map((entry) => (
            <div key={`${entry.trackId}-${entry.deviceName}`} role="status">
                <ExportMessage tone="warning">
                    <p>
                        Toaster &quot;{entry.deviceName}&quot; on &quot;{entry.trackName}&quot; has a sequencer pattern
                        that is not in the arrangement. Use To timeline on the device to include it in the export.
                    </p>
                </ExportMessage>
            </div>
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
            <Button variant="default" size="dialog" onClick={onCancel}>
                Cancel export
            </Button>
        );
    }
    if (progress === 100) {
        return (
            <Button variant="default" size="dialog" onClick={onClose}>
                Close
            </Button>
        );
    }
    return (
        <>
            <Button variant="ghost" size="dialog" onClick={onClose} data-testid="export-cancel">
                Cancel
            </Button>
            <Button
                variant="primary"
                size="dialog"
                onClick={onExport}
                data-testid="export-start"
                disabled={browserExportUnavailable || (mode !== 'render-to-clip' && formatsEmpty) || exportActive}
                aria-describedby={browserExportDescriptionId}
            >
                {mode === 'render-to-clip' ? 'Render to clip' : `Export ${mode}`}
            </Button>
        </>
    );
};
