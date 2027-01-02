import { useEffect, useRef, useState } from 'react';

import { buildDiagnosticReport } from '../../useCases/diagnosticReport/buildDiagnosticReport';
import { saveDiagnosticReport } from '../../useCases/diagnosticReport/saveDiagnosticReport';

const DEFAULT_REPORT_FILE_NAME = 'sourdaw-diagnostic-report.txt';

export type DiagnosticReportDialogController = {
    loading: boolean;
    reportText: string | null;
    loadError: string | null;
    saving: boolean;
    statusMessage: string | null;
    statusKind: 'info' | 'error' | null;
    onSave: () => void;
    onCopy: () => void;
};

/** Manage loading, preview, saving, and synchronous clipboard copy for DiagnosticReportDialog. */
export function useDiagnosticReportDialog(open: boolean): DiagnosticReportDialogController {
    const [prevOpen, setPrevOpen] = useState(open);
    const [loading, setLoading] = useState(open);
    const [reportText, setReportText] = useState<string | null>(null);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const [statusMessage, setStatusMessage] = useState<string | null>(null);
    const [statusKind, setStatusKind] = useState<'info' | 'error' | null>(null);

    const mountedRef = useRef(true);
    const savingRef = useRef(false);
    const generationRef = useRef(0);

    if (prevOpen !== open) {
        setPrevOpen(open);
        setLoading(open);
        setReportText(null);
        setLoadError(null);
        setSaving(false);
        setStatusMessage(null);
        setStatusKind(null);
    }

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    useEffect(() => {
        generationRef.current += 1;
        savingRef.current = false;
        if (!open) {
            return undefined;
        }

        const controller = new AbortController();
        void (async () => {
            try {
                const text = await buildDiagnosticReport();
                if (!controller.signal.aborted) {
                    setReportText(text);
                    setLoading(false);
                }
            } catch {
                if (!controller.signal.aborted) {
                    setLoadError('Could not collect diagnostic information.');
                    setLoading(false);
                }
            }
        })();

        return () => {
            controller.abort();
        };
    }, [open]);

    const onSave = (): void => {
        if (reportText === null || savingRef.current) {
            return;
        }
        savingRef.current = true;
        const capturedText = reportText;
        const capturedGeneration = generationRef.current;
        setSaving(true);
        setStatusMessage(null);
        setStatusKind(null);

        void saveDiagnosticReport(capturedText, DEFAULT_REPORT_FILE_NAME)
            .then(
                (result) => {
                    if (!mountedRef.current || generationRef.current !== capturedGeneration) {
                        return;
                    }
                    if (result.status === 'saved') {
                        setStatusMessage(`Saved as ${result.fileName}.`);
                        setStatusKind('info');
                    }
                },
                () => {
                    if (!mountedRef.current || generationRef.current !== capturedGeneration) {
                        return;
                    }
                    setStatusMessage('Could not save the diagnostic report.');
                    setStatusKind('error');
                }
            )
            .finally(() => {
                if (generationRef.current === capturedGeneration) {
                    savingRef.current = false;
                }
                if (mountedRef.current && generationRef.current === capturedGeneration) {
                    setSaving(false);
                }
            });
    };

    const onCopy = (): void => {
        if (reportText === null) {
            return;
        }
        if (
            typeof navigator === 'undefined' ||
            navigator.clipboard === undefined ||
            typeof navigator.clipboard.writeText !== 'function'
        ) {
            setStatusMessage('Clipboard access is unavailable in this environment.');
            setStatusKind('error');
            return;
        }
        const capturedText = reportText;
        const capturedGeneration = generationRef.current;
        let writePromise: Promise<void>;
        try {
            writePromise = navigator.clipboard.writeText(capturedText);
        } catch {
            setStatusMessage('Could not copy the diagnostic report to the clipboard.');
            setStatusKind('error');
            return;
        }

        void writePromise.then(
            () => {
                if (mountedRef.current && generationRef.current === capturedGeneration) {
                    setStatusMessage('Diagnostic report copied to clipboard.');
                    setStatusKind('info');
                }
            },
            () => {
                if (mountedRef.current && generationRef.current === capturedGeneration) {
                    setStatusMessage('Could not copy the diagnostic report to the clipboard.');
                    setStatusKind('error');
                }
            }
        );
    };

    return {
        loading,
        reportText,
        loadError,
        saving,
        statusMessage,
        statusKind,
        onSave,
        onCopy,
    };
}
