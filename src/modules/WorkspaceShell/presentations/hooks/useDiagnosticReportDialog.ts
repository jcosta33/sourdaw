import { useEffect, useRef, useState, type RefObject } from 'react';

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

type StatusSetter = {
    setStatusMessage: (message: string | null) => void;
    setStatusKind: (kind: 'info' | 'error' | null) => void;
};

type SaveReportInput = StatusSetter & {
    reportText: string | null;
    savingRef: RefObject<boolean>;
    mountedRef: RefObject<boolean>;
    generationRef: RefObject<number>;
    setSaving: (saving: boolean) => void;
};

type CopyReportInput = StatusSetter & {
    reportText: string | null;
    mountedRef: RefObject<boolean>;
    generationRef: RefObject<number>;
};

type ClipboardWriteText = (text: string) => Promise<void>;

function readClipboardWriteText(): ClipboardWriteText | null {
    const nav: unknown = Reflect.get(globalThis, 'navigator');
    if (typeof nav !== 'object' || nav === null) {
        return null;
    }
    const clipboard: unknown = Reflect.get(nav, 'clipboard');
    if (typeof clipboard !== 'object' || clipboard === null) {
        return null;
    }
    const writeText: unknown = Reflect.get(clipboard, 'writeText');
    if (typeof writeText !== 'function') {
        return null;
    }
    return (text: string) => {
        const result: unknown = Reflect.apply(writeText, clipboard, [text]);
        return Promise.resolve(result).then(() => undefined);
    };
}

async function runSaveReport({
    reportText,
    savingRef,
    mountedRef,
    generationRef,
    setSaving,
    setStatusMessage,
    setStatusKind,
}: SaveReportInput): Promise<void> {
    if (reportText === null || savingRef.current) {
        return;
    }
    savingRef.current = true;
    const capturedGeneration = generationRef.current;
    setSaving(true);
    setStatusMessage(null);
    setStatusKind(null);

    try {
        const result = await saveDiagnosticReport(reportText, DEFAULT_REPORT_FILE_NAME);
        if (mountedRef.current && generationRef.current === capturedGeneration && result.status === 'saved') {
            setStatusMessage(`Saved as ${result.fileName}.`);
            setStatusKind('info');
        }
    } catch {
        if (mountedRef.current && generationRef.current === capturedGeneration) {
            setStatusMessage('Could not save the diagnostic report.');
            setStatusKind('error');
        }
    } finally {
        if (generationRef.current === capturedGeneration) {
            savingRef.current = false;
        }
        if (mountedRef.current && generationRef.current === capturedGeneration) {
            setSaving(false);
        }
    }
}

async function awaitClipboardWrite({
    writePromise,
    mountedRef,
    generationRef,
    capturedGeneration,
    setStatusMessage,
    setStatusKind,
}: StatusSetter & {
    writePromise: Promise<void>;
    mountedRef: RefObject<boolean>;
    generationRef: RefObject<number>;
    capturedGeneration: number;
}): Promise<void> {
    try {
        await writePromise;
        if (mountedRef.current && generationRef.current === capturedGeneration) {
            setStatusMessage('Diagnostic report copied to clipboard.');
            setStatusKind('info');
        }
    } catch {
        if (mountedRef.current && generationRef.current === capturedGeneration) {
            setStatusMessage('Could not copy the diagnostic report to the clipboard.');
            setStatusKind('error');
        }
    }
}

function runCopyReport({
    reportText,
    mountedRef,
    generationRef,
    setStatusMessage,
    setStatusKind,
}: CopyReportInput): void {
    if (reportText === null) {
        return;
    }
    const writeText = readClipboardWriteText();
    if (writeText === null) {
        setStatusMessage('Clipboard access is unavailable in this environment.');
        setStatusKind('error');
        return;
    }
    const capturedGeneration = generationRef.current;
    let writePromise: Promise<void>;
    try {
        writePromise = writeText(reportText);
    } catch {
        setStatusMessage('Could not copy the diagnostic report to the clipboard.');
        setStatusKind('error');
        return;
    }

    void awaitClipboardWrite({
        writePromise,
        mountedRef,
        generationRef,
        capturedGeneration,
        setStatusMessage,
        setStatusKind,
    });
}

async function loadDiagnosticReport({
    signal,
    setReportText,
    setLoadError,
    setLoading,
}: {
    signal: AbortSignal;
    setReportText: (text: string | null) => void;
    setLoadError: (error: string | null) => void;
    setLoading: (loading: boolean) => void;
}): Promise<void> {
    try {
        const text = await buildDiagnosticReport();
        if (!signal.aborted) {
            setReportText(text);
            setLoading(false);
        }
    } catch {
        if (!signal.aborted) {
            setLoadError('Could not collect diagnostic information.');
            setLoading(false);
        }
    }
}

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
        void loadDiagnosticReport({ signal: controller.signal, setReportText, setLoadError, setLoading });
        return () => controller.abort();
    }, [open]);

    return {
        loading,
        reportText,
        loadError,
        saving,
        statusMessage,
        statusKind,
        onSave: () => {
            void runSaveReport({
                reportText,
                savingRef,
                mountedRef,
                generationRef,
                setSaving,
                setStatusMessage,
                setStatusKind,
            });
        },
        onCopy: () => runCopyReport({ reportText, mountedRef, generationRef, setStatusMessage, setStatusKind }),
    };
}
