import { type ReactElement, useId } from 'react';

import { Button } from '#/components/ui/button';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '#/components/ui/dialog';
import { DIALOG_SERVICE_LAYER } from '#/infra/dialogService/dialogServiceLayer';
import { cn } from '#/utils/Styles/cn';
import { LIFTED_SURFACE_CLASS_NAME } from '#/utils/UI/liftedSurface';

export type DiagnosticReportDialogProps = {
    open: boolean;
    onClose: () => void;
    loading: boolean;
    reportText: string | null;
    loadError: string | null;
    saving: boolean;
    statusMessage: string | null;
    statusKind: 'info' | 'error' | null;
    onSave: () => void;
    onCopy: () => void;
};

type ReportPreviewBodyProps = {
    loading: boolean;
    loadError: string | null;
    reportText: string | null;
};

const ReportPreviewBody = ({ loading, loadError, reportText }: ReportPreviewBodyProps): ReactElement => {
    if (loading) {
        return (
            <div role="status" className="py-10 text-center text-xs text-text-secondary">
                Collecting diagnostic information…
            </div>
        );
    }
    if (loadError !== null) {
        return (
            <div
                role="alert"
                className="rounded-sm border border-state-danger/40 bg-surface-inset p-3 text-xs text-state-danger"
            >
                {loadError}
            </div>
        );
    }
    return (
        <textarea
            readOnly
            aria-label="Diagnostic report preview"
            value={reportText ?? ''}
            rows={16}
            className="min-h-[260px] w-full resize-none rounded-sm border border-border-subtle bg-surface-inset p-3 font-mono text-[11px] leading-4 text-text-primary focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-hidden"
        />
    );
};

export const DiagnosticReportDialog = ({
    open,
    onClose,
    loading,
    reportText,
    loadError,
    saving,
    statusMessage,
    statusKind,
    onSave,
    onCopy,
}: DiagnosticReportDialogProps): ReactElement => {
    const descriptionId = useId();
    const actionsDisabled = loading || reportText === null;

    return (
        <Dialog
            open={open}
            onOpenChange={(nextOpen) => {
                if (!nextOpen) {
                    onClose();
                }
            }}
        >
            <DialogContent
                size="lg"
                showCloseButton={false}
                overlayClassName={DIALOG_SERVICE_LAYER}
                aria-describedby={descriptionId}
                className={cn(
                    DIALOG_SERVICE_LAYER,
                    'flex max-h-[calc(100dvh-2rem)] w-[640px] max-w-[calc(100%-2rem)] flex-col gap-4 p-6',
                    LIFTED_SURFACE_CLASS_NAME
                )}
            >
                <DialogHeader>
                    <DialogTitle className="text-heading text-text-primary">Diagnostic Report</DialogTitle>
                    <DialogDescription id={descriptionId} className="text-[13px] leading-5 text-text-secondary">
                        Nothing is sent automatically. Inspect every line below before saving or copying. Raw crash dump
                        files (.dmp) contain process memory and are excluded by default.
                    </DialogDescription>
                </DialogHeader>

                <ReportPreviewBody loading={loading} loadError={loadError} reportText={reportText} />

                {statusMessage !== null ? (
                    <p
                        role={statusKind === 'error' ? 'alert' : 'status'}
                        className={statusKind === 'error' ? 'text-xs text-state-danger' : 'text-xs text-text-secondary'}
                    >
                        {statusMessage}
                    </p>
                ) : null}

                <DialogFooter>
                    <Button type="button" variant="default" onClick={onClose}>
                        Close
                    </Button>
                    <Button type="button" variant="default" disabled={actionsDisabled} onClick={onCopy}>
                        Copy
                    </Button>
                    <Button type="button" variant="primary" disabled={actionsDisabled || saving} onClick={onSave}>
                        {saving ? 'Saving…' : 'Save Report…'}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};
