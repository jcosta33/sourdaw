import { cancelExport } from '#/modules/AudioEngine/useCases';

import { getDeliveryPresets } from '../../useCases/getDeliveryPresets';

import { readExportAudioContext } from './exportDialogDraft';
import {
    abandonStaleDestination,
    cleanupExportRun,
    createExportRun,
    executeExportRun,
    handleExportRunError,
    prepareExportDestination,
} from './exportDialogRun';
import { resolveExportDialogTargetPlan } from './exportDialogTargets';

import type {
    ActiveExport,
    CurrentRef,
    ExportDialogSessionControl,
    ExportDialogSessionInput,
    ExportDialogSessionRefs,
    TargetPlan,
} from './exportDialogSessionTypes';

export const clearTimers = (timers: Set<ReturnType<typeof setTimeout>>): void => {
    for (const timer of timers) {
        clearTimeout(timer);
    }
    timers.clear();
};

export const createExportDialogSessionControl = (refs: ExportDialogSessionRefs): ExportDialogSessionControl => {
    const ownsDialog = (session: number): boolean => refs.openSessionRef.current === session && refs.openRef.current;
    const scheduleForSession = (session: number, delayMs: number, callback: () => void): void => {
        if (!ownsDialog(session)) {
            return;
        }
        const timers = refs.sessionTimersRef.current;
        const timer = setTimeout(() => {
            timers.delete(timer);
            if (ownsDialog(session)) {
                callback();
            }
        }, delayMs);
        timers.add(timer);
    };
    return { ownsDialog, scheduleForSession };
};

type ExportTargetPlanResult = { ok: true; targetPlan: TargetPlan } | { ok: false; error: string };

const planExportTargets = (
    input: ExportDialogSessionInput,
    exportMode: 'mixdown' | 'stems',
    sourceSampleRate: number | undefined
): ExportTargetPlanResult => {
    if (input.draft.mode === 'render-to-clip') {
        return { ok: true, targetPlan: [] };
    }
    try {
        const targetPlan = resolveExportDialogTargetPlan({
            selectedTargetIds: input.draft.selectedTargetIds,
            customDraft: input.draft.customDraft,
            targetDrafts: input.draft.targetDrafts,
            podcastMetadata: input.draft.podcastMetadata,
            deliveryPresets: getDeliveryPresets(),
            sourceSampleRate,
            includeWavLoudnessReports: input.draft.includeWavLoudnessReports,
            exportMode,
        });
        return { ok: true, targetPlan };
    } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : 'Invalid delivery target.' };
    }
};

/** Only stems carry loudness reports, so a tick left from there must not reach another kind of export. */
const withStemsOnlyReports = (input: ExportDialogSessionInput): ExportDialogSessionInput => ({
    ...input,
    draft: {
        ...input.draft,
        includeWavLoudnessReports: input.draft.mode === 'stems' && input.draft.includeWavLoudnessReports,
    },
});

const runExportDialogSession = async (
    dialogInput: ExportDialogSessionInput,
    control: ExportDialogSessionControl
): Promise<void> => {
    const input = withStemsOnlyReports(dialogInput);
    const { refs, setters } = input;
    const session = refs.openSessionRef.current;
    if (refs.activeExportRef.current?.session === session) {
        return;
    }
    if (input.browserExportUnavailable) {
        return;
    }
    setters.setErrorText('');
    setters.setFileName('');
    const audioContextSnapshot = readExportAudioContext();
    const exportMode: 'mixdown' | 'stems' = input.draft.mode === 'stems' ? 'stems' : 'mixdown';
    const plan = planExportTargets(input, exportMode, audioContextSnapshot?.sampleRate);
    if (!plan.ok) {
        setters.setErrorText(plan.error);
        setters.setProgress(0);
        return;
    }
    refs.cancelledRef.current = false;
    refs.commitStartedRef.current = false;
    const loweredRun = input.lowered.startExport({ mode: exportMode, targets: plan.targetPlan });
    const cancellation = new AbortController();
    const activeExport = { session, cancellation };
    refs.activeExportRef.current = activeExport;
    const run = createExportRun({
        input,
        control,
        session,
        cancellation,
        activeExport,
        targetPlan: plan.targetPlan,
        exportMode,
        audioContextSnapshot,
        loweredRun,
    });
    if (input.draft.mode !== 'render-to-clip' && !(await prepareExportDestination(run))) {
        return;
    }
    if (await abandonStaleDestination(run)) {
        return;
    }
    setters.setExporting(true);
    setters.setProgress(0);
    setters.setStatusText('Preparing export…');
    try {
        await executeExportRun(run);
    } catch (error) {
        handleExportRunError(run, error);
    } finally {
        await cleanupExportRun(run);
    }
};

export const cancelExportDialogSession = (input: ExportDialogSessionInput): void => {
    const { refs, setters } = input;
    // The Cancel export button stays visible through the cancelled window: a repeat click must
    // not replace "Export cancelled." with "Cancelling export…".
    if (refs.cancelledRef.current || refs.commitStartedRef.current) {
        return;
    }
    refs.cancelledRef.current = true;
    refs.activeExportRef.current?.cancellation.abort();
    cancelExport();
    setters.setStatusText('Cancelling export…');
};

export const closeExportDialogSession = (input: ExportDialogSessionInput): void => {
    const { refs } = input;
    refs.cancelledRef.current = true;
    if (!refs.commitStartedRef.current) {
        refs.activeExportRef.current?.cancellation.abort();
        cancelExport();
    }
    input.onClose();
};

export const startExportDialogSession = (input: ExportDialogSessionInput): Promise<void> => {
    const control = createExportDialogSessionControl(input.refs);
    return runExportDialogSession(input, control);
};

export const endExportDialogSession = (input: {
    commitStartedRef: CurrentRef<boolean>;
    activeExportRef: CurrentRef<ActiveExport | null>;
    cancelledRef: CurrentRef<boolean>;
}): void => {
    if (input.commitStartedRef.current) {
        return;
    }
    const cancellation = input.activeExportRef.current?.cancellation;
    if (cancellation && !cancellation.signal.aborted) {
        input.cancelledRef.current = true;
        cancellation.abort();
        cancelExport();
    }
};
