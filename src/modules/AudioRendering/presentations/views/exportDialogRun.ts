import { logger } from '#/infra/logger/appLogger';
import { defaultSoloModeState, soloModeStore, trackStore, type Track } from '#/modules/Arrangement/stores';
import { engineRtDiagnosticsStore } from '#/modules/AudioEngine/stores';
import {
    engineSampleRateOf,
    exportStems,
    renderOffline,
    restoreCachedAudioBuffersFromIdb,
} from '#/modules/AudioEngine/useCases';
import { automationStore, modulationStore } from '#/modules/Automation/stores';
import { buildOfflineModulatorPlans } from '#/modules/Automation/useCases';
import { captureProjectRootIdentity } from '#/modules/CrdtDocument/useCases';
import { defaultExternalPluginTailState, externalPluginTailStore } from '#/modules/PluginHost/stores';
import { refreshExternalPluginTails } from '#/modules/PluginHost/useCases';
import { isNativeProjectRuntimeAvailable } from '#/modules/Project/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type ExportAudioSource } from '../../models/ExportAudioSource';
import { selectNativeAudioExportDirectory } from '../../useCases/audioExport/selectNativeAudioExportDirectory';
import { selectNativeAudioExportFile } from '../../useCases/audioExport/selectNativeAudioExportFile';
import { streamExport } from '../../useCases/audioExport/streamExport';
import { renderToClip } from '../../useCases/renderToClip';

import { deriveStemFileBaseNames } from './deriveStemFileBaseNames';
import { type TailDetectionSnapshot, resolveEffectiveTailSeconds, resolveExportRange } from './exportDialogDraft';
import { requiresExportArchive } from './exportDialogTargets';
import { describeLoudnessReports, formatExportLimitedWarning, resolveExportMime } from './exportDialogText';

import type {
    ActiveExport,
    ExportDialogSessionControl,
    ExportDialogSessionInput,
    ExportRunContext,
    LoweredFilesRun,
    TargetPlan,
} from './exportDialogSessionTypes';

/** How much of the bar rendering fills. Encoding takes the rest. */
const MIXDOWN_RENDER_SHARE = 60;
const STEMS_RENDER_SHARE = 50;

const currentSession = (run: ExportRunContext): boolean => run.control.ownsDialog(run.session);

/** Stems take turns at rendering and encoding, so each climbs on its own. 100 is kept for what is saved. */
const reportProgress = (run: ExportRunContext, done: { rendered?: number; encoded?: number }): void => {
    run.renderedFraction = Math.max(run.renderedFraction, done.rendered ?? 0);
    run.encodedFraction = Math.max(run.encodedFraction, done.encoded ?? 0);
    const percent = run.renderedFraction * run.renderShare + run.encodedFraction * (100 - run.renderShare);
    run.input.setters.setProgress(Math.min(99, percent));
};

const clearActiveExport = (run: ExportRunContext): void => {
    const { activeExportRef, commitStartedRef } = run.input.refs;
    if (activeExportRef.current === run.activeExport) {
        activeExportRef.current = null;
        commitStartedRef.current = false;
    }
};

const endedCancelled = (run: ExportRunContext): boolean => run.cancellation.signal.aborted && !run.committed;

const checkCancelled = (run: ExportRunContext): void => {
    if (run.cancellation.signal.aborted || !currentSession(run)) {
        throw new Error('Export cancelled');
    }
};

const destinationBelongsToSession = (run: ExportRunContext): boolean =>
    !run.cancellation.signal.aborted && currentSession(run);

const finishCancelledPreparation = (run: ExportRunContext): void => {
    if (!currentSession(run)) {
        return;
    }
    const { setters } = run.input;
    setters.setProgress(0);
    setters.setFileName('');
    setters.setStatusText('Export cancelled.');
    run.control.scheduleForSession(run.session, 1500, () => {
        setters.setExporting(false);
    });
};

const primaryDeliveryTarget = (targetPlan: TargetPlan) => {
    const target = targetPlan[0];
    if (!target) {
        throw new Error('Delivery target settings are unavailable.');
    }
    return target;
};

const requiresArchive = (run: ExportRunContext): boolean =>
    requiresExportArchive({
        mode: run.input.draft.mode,
        fileCount: run.targetPlan.reduce((count, target) => count + target.formats.length, 0),
    });

const selectNativeDestination = async (run: ExportRunContext): Promise<boolean> => {
    if (requiresArchive(run)) {
        run.nativeDirPath = await selectNativeAudioExportDirectory();
        return Boolean(run.nativeDirPath);
    }
    const primary = primaryDeliveryTarget(run.targetPlan);
    run.nativeFilePath = await selectNativeAudioExportFile({
        formats: primary.formats,
        suggestedName: `${run.baseName}.${primary.formats[0] ?? 'wav'}`,
    });
    return Boolean(run.nativeFilePath);
};

const handleDestinationFailure = (run: ExportRunContext, error: unknown): void => {
    const { setters } = run.input;
    if (!currentSession(run)) {
        clearActiveExport(run);
        return;
    }
    if (run.input.refs.cancelledRef.current) {
        finishCancelledPreparation(run);
        clearActiveExport(run);
        return;
    }
    if (error instanceof Error && error.name === 'AbortError') {
        setters.setExporting(false);
        clearActiveExport(run);
        return;
    }
    const message = error instanceof Error ? error.message : 'Export storage is unavailable.';
    setters.setExporting(false);
    setters.setErrorText(message);
    setters.setStatusText('Export failed.');
    setters.setProgress(0);
    notifyUser(message, 'error');
    clearActiveExport(run);
};

const openExportStorage = async (run: ExportRunContext, native: boolean): Promise<void> => {
    const { setters } = run.input;
    const archive = requiresArchive(run);
    const primaryExt = primaryDeliveryTarget(run.targetPlan).formats[0] ?? 'wav';
    const extension = archive ? '.zip' : `.${primaryExt}`;
    setters.setExporting(true);
    setters.setStatusText('Opening export storage...');
    let destination: Parameters<typeof streamExport>[0]['destination'];
    if (native) {
        destination = {
            kind: 'native',
            directoryPath: run.nativeDirPath ?? undefined,
            selectedFilePath: run.nativeFilePath ?? undefined,
        };
    } else {
        destination = {
            kind: 'browser',
            archive,
            suggestedName: `${run.baseName}${extension}`,
            extension,
            mime: resolveExportMime({ archive, primaryExt }),
        };
    }
    run.output = await streamExport({
        destination,
        targets: run.targetPlan,
        checkCancelled: () => checkCancelled(run),
        signal: run.cancellation.signal,
        includeWavLoudnessReports: run.input.draft.includeWavLoudnessReports,
        exportMode: run.exportMode,
    });
    setters.setFileName(run.output.singleFileName);
};

export const prepareExportDestination = async (run: ExportRunContext): Promise<boolean> => {
    try {
        const native = isNativeProjectRuntimeAvailable();
        if (native && !(await selectNativeDestination(run))) {
            clearActiveExport(run);
            return false;
        }
        if (run.cancellation.signal.aborted || !currentSession(run)) {
            finishCancelledPreparation(run);
            clearActiveExport(run);
            return false;
        }
        await openExportStorage(run, native);
        if (run.input.refs.cancelledRef.current || !currentSession(run)) {
            run.cancellation.abort();
        }
    } catch (error) {
        handleDestinationFailure(run, error);
        return false;
    }
    return true;
};

export const abandonStaleDestination = async (run: ExportRunContext): Promise<boolean> => {
    if (destinationBelongsToSession(run)) {
        return false;
    }
    try {
        await run.output?.abort();
    } catch (cleanupError) {
        logger.error(new Error('Export cleanup failed', { cause: cleanupError }));
    }
    if (run.cancellation.signal.aborted && currentSession(run)) {
        finishCancelledPreparation(run);
    }
    clearActiveExport(run);
    return true;
};

const whileNotCancelled =
    <Args extends unknown[]>(run: ExportRunContext, report: (...args: Args) => void) =>
    (...args: Args): void => {
        if (!endedCancelled(run) && currentSession(run)) {
            report(...args);
        }
    };

const isFrozenFreezeState = (freezeState: Track['freezeState'] | undefined): boolean =>
    freezeState?.status === 'frozen';

const prepareAudioSources = async (run: ExportRunContext): Promise<void> => {
    const ctx = run.audioContextSnapshot;
    if (ctx) {
        const exportTracks = trackStore.value?.tracks ?? [];
        const neededIds = exportTracks
            .flatMap((time) => time.clips.map((context) => context.audioBufferId))
            .filter((id): id is string => Boolean(id));
        const frozenTracks = exportTracks.filter((track) => isFrozenFreezeState(track.freezeState));
        const frozenIds = frozenTracks
            .map((track) => track.freezeState.frozenBufferId)
            .filter((id): id is string => Boolean(id));
        await restoreCachedAudioBuffersFromIdb({
            audioContext: ctx,
            bufferIds: neededIds.length > 0 ? [...neededIds, ...frozenIds] : undefined,
        });
    } else {
        logger.warn('AudioContext not available during export — skipping IDB restore. Buffers may be incomplete.');
    }
    await refreshExternalPluginTails();
};

const prepareRenderPlan = (run: ExportRunContext): void => {
    const tracks = trackStore.value?.tracks ?? [];
    const soloMode = soloModeStore.value?.soloMode ?? defaultSoloModeState.soloMode;
    const honorMuted = run.input.draft.mode !== 'stems';
    run.modulators = structuredClone(modulationStore.value?.modulators ?? []);
    let modulatorPlans: TailDetectionSnapshot['modulatorPlans'] = [];
    if (run.input.draft.autoTail) {
        modulatorPlans = buildOfflineModulatorPlans({ tracks, modulators: run.modulators });
    }
    const snapshot: TailDetectionSnapshot = {
        tracks,
        soloMode,
        automationLanes: automationStore.value?.lanes ?? [],
        modulatorPlans,
        hostedTailSamplesByInstanceId: (externalPluginTailStore.value ?? defaultExternalPluginTailState)
            .tailSamplesByInstanceId,
        engineSampleRate: engineSampleRateOf(engineRtDiagnosticsStore.value),
    };
    const { startBeat, durationBeats } = resolveExportRange({
        range: run.input.draft.range,
        tracks,
        honorMuted,
        soloMode,
        loopAvailable: run.input.rangeView.loopAvailable,
        loopStart: run.input.rangeView.loopStart,
        loopEnd: run.input.rangeView.loopEnd,
        marqueeSelection: run.input.rangeView.marqueeSelection,
    });
    run.tracks = tracks;
    run.startBeat = startBeat;
    run.durationBeats = durationBeats;
    run.tail = resolveEffectiveTailSeconds({
        autoTail: run.input.draft.autoTail,
        tailSeconds: run.input.draft.tailSeconds,
        honorMuted,
        snapshot,
    });
};

const reportRenderWarnings = (warnings: ReadonlySet<string>, label: 'Export' | 'Render'): void => {
    if (warnings.size === 0) {
        return;
    }
    if (warnings.size === 1) {
        const [warning] = warnings;
        notifyUser(`${label} warning: ${warning ?? ''}`, 'warning');
        return;
    }
    notifyUser(`${label} completed with ${warnings.size} warnings — check the console for details.`, 'warning');
};

const serializeExportAudio = async (
    run: ExportRunContext,
    input: {
        buffer: ExportAudioSource;
        name: string;
        index: number;
        total: number;
        stemId?: string;
        limitedTargets?: Set<string>;
    }
): Promise<void> => {
    const output = run.output;
    if (!output) {
        throw new Error('Export storage is unavailable.');
    }
    const passes = run.targetPlan.flatMap((target) => target.formats.map((format) => ({ id: target.id, format })));
    const written = await output.writeAudio({
        source: input.buffer,
        name: input.name,
        stemId: input.stemId,
        onProgress: whileNotCancelled(run, (format, fraction, targetId, fileName) => {
            const pass = passes.findIndex((candidate) => candidate.id === targetId && candidate.format === format);
            const target = run.targetPlan.find((candidate) => candidate.id === targetId);
            if (!target) {
                throw new Error('Delivery target settings are unavailable.');
            }
            run.input.setters.setStatusText(`Encoding ${target.name} (${format.toUpperCase()})…`);
            run.input.setters.setFileName(fileName);
            const encoded = (input.index + (pass + fraction) / passes.length) / input.total;
            reportProgress(run, { encoded });
        }),
        onLimited: (target, reason) => {
            if (run.exportMode === 'stems') {
                if (input.limitedTargets?.has(target.id)) {
                    return;
                }
                input.limitedTargets?.add(target.id);
            }
            notifyUser(
                formatExportLimitedWarning({
                    exportMode: run.exportMode,
                    itemName: input.name,
                    targetName: target.name,
                    targetLufs: target.targetLufs,
                    ceilingDbTp: target.ceilingDbTp,
                    reason,
                }),
                'warning'
            );
        },
    });
    run.loweredRun.add(written.lowered, passes.length);
};

const requireRenderProject = (projectRoot: string): void => {
    if (captureProjectRootIdentity() !== projectRoot) {
        throw new Error('Render to clip stopped because the active project changed.');
    }
};

const runRenderToClipExport = async (run: ExportRunContext, projectRoot: string): Promise<void> => {
    const { setters } = run.input;
    setters.setStatusText('Rendering clip…');
    const renderSampleRate = run.audioContextSnapshot?.sampleRate ?? 48_000;
    const rtcWarnings = new Set<string>();
    const buffer = await renderOffline({
        durationBeats: run.durationBeats,
        startBeat: run.startBeat,
        tailSeconds: run.tail,
        modulators: run.modulators,
        sampleRate: renderSampleRate,
        onProgress: whileNotCancelled(run, (frac: number) => {
            const barPct = frac * 100;
            reportProgress(run, { rendered: frac });
            if (Math.round(barPct) % 5 === 0) {
                setters.setStatusText('Rendering clip…');
            }
        }),
        onWarning: whileNotCancelled(run, (msg: string) => {
            logger.warn(msg);
            rtcWarnings.add(msg);
        }),
    });
    reportRenderWarnings(rtcWarnings, 'Render');
    if (endedCancelled(run)) {
        return;
    }
    requireRenderProject(projectRoot);
    const endBeat = run.startBeat + run.durationBeats;
    const clipName = `Render ${new Date(run.ts).toLocaleTimeString()}`;
    const result = await renderToClip({
        targetTrackId: run.input.draft.renderTargetTrackId,
        startBeat: run.startBeat,
        endBeat,
        tailSeconds: run.tail,
        buffer,
        name: clipName,
        shouldCommit: () => !endedCancelled(run) && captureProjectRootIdentity() === projectRoot,
    });
    if (!result) {
        if (!endedCancelled(run)) {
            requireRenderProject(projectRoot);
        }
        throw new Error('Render to clip: failed to place clip on target track.');
    }
    setters.setProgress(100);
    setters.setStatusText('Clip ready in the timeline.');
    notifyUser('Rendered audio placed as a new clip', 'success');
    run.control.scheduleForSession(run.session, 1500, run.input.onClose);
};

const runStemsExport = async (run: ExportRunContext): Promise<void> => {
    const { setters } = run.input;
    setters.setStatusText('Rendering stems…');
    // Accumulate warnings and emit a single summary toast to avoid notification spam
    const stemWarnings = new Set<string>();
    const limitedTargets = new Set<string>();
    let stemBaseNames = new Map<string, string>();
    const stemSet = run.output?.holdStems((source, stem) =>
        serializeExportAudio(run, {
            buffer: source,
            name: stem.name,
            index: stem.index,
            total: stem.total,
            stemId: stem.stemId,
            limitedTargets,
        })
    );
    if (!stemSet) {
        throw new Error('Export storage is unavailable.');
    }
    run.renderShare = STEMS_RENDER_SHARE;
    await exportStems({
        durationBeats: run.durationBeats,
        startBeat: run.startBeat,
        tailSeconds: run.tail,
        modulators: run.modulators,
        sampleRate: run.canonicalSampleRate,
        onStemPlan: async (ids, shape) => {
            stemBaseNames = deriveStemFileBaseNames({ stemTrackIds: ids, orderedTracks: run.tracks });
            await stemSet.plan({ stemCount: ids.length, ...shape });
        },
        onStem: async (trackId, buffer, index, total) => {
            const name = stemBaseNames.get(trackId) ?? trackId;
            await stemSet.add(buffer, { name, index, total, stemId: trackId });
        },
        onProgress: whileNotCancelled(run, (fraction: number) => {
            reportProgress(run, { rendered: fraction });
            // Short of the last stem, rendering goes on, so an encoded file's line no longer holds.
            if (fraction < 1) {
                setters.setStatusText('Rendering stems…');
                setters.setFileName('');
            }
        }),
        onWarning: whileNotCancelled(run, (message: string) => {
            logger.warn(message);
            stemWarnings.add(message);
        }),
    });
    if (endedCancelled(run)) {
        return;
    }
    await stemSet.writeHeld();
    if (!endedCancelled(run)) {
        reportRenderWarnings(stemWarnings, 'Export');
    }
};

const runMixdownExport = async (run: ExportRunContext): Promise<void> => {
    const { setters } = run.input;
    setters.setStatusText('Rendering mixdown…');
    run.renderShare = MIXDOWN_RENDER_SHARE;
    const mixWarnings = new Set<string>();
    await renderOffline({
        onRendered: async (source) =>
            serializeExportAudio(run, { buffer: source, name: run.baseName, index: 0, total: 1 }),
        durationBeats: run.durationBeats,
        startBeat: run.startBeat,
        tailSeconds: run.tail,
        modulators: run.modulators,
        sampleRate: run.canonicalSampleRate,
        bandLimitUnityAudioClips:
            !isNativeProjectRuntimeAvailable() &&
            run.targetPlan.some((target) => target.formats.includes('wav')) &&
            run.targetPlan.every((target) => target.sampleRate === run.canonicalSampleRate),
        onProgress: whileNotCancelled(run, (frac: number) => {
            const barPct = frac * MIXDOWN_RENDER_SHARE;
            reportProgress(run, { rendered: frac });
            if (Math.round(barPct) % 5 === 0) {
                setters.setStatusText('Rendering mixdown…');
            }
        }),
        onWarning: whileNotCancelled(run, (msg: string) => {
            logger.warn(msg);
            mixWarnings.add(msg);
        }),
    });
    reportRenderWarnings(mixWarnings, 'Export');
    if (endedCancelled(run)) {
        return;
    }
};

const commitExportOutput = async (run: ExportRunContext): Promise<void> => {
    if (!run.output) {
        return;
    }
    await run.output.commit(() => {
        run.committed = true;
        if (run.input.refs.activeExportRef.current === run.activeExport) {
            run.input.refs.commitStartedRef.current = true;
        }
    });
};

const finishExportSuccess = (run: ExportRunContext): void => {
    const { setters } = run.input;
    setters.setProgress(100);
    setters.setFileName(run.output?.singleFileName ?? '');
    const reports = describeLoudnessReports(run.output?.reportedFiles() ?? 0);
    if (reports) {
        setters.setStatusText(`Export complete. ${reports} written.`);
        notifyUser(`Audio and ${reports} exported`, 'success');
    } else {
        setters.setStatusText('Export complete.');
        notifyUser('Audio exported', 'success');
    }
    // Auto-close after 2.5s unless a lowered file is left to read, and only if this session still owns the dialog
    run.loweredRun.publish(() => run.control.scheduleForSession(run.session, 2500, run.input.onClose));
};

export const executeExportRun = async (run: ExportRunContext): Promise<void> => {
    checkCancelled(run);
    const inlineProjectRoot = run.input.draft.mode === 'render-to-clip' ? captureProjectRootIdentity() : null;
    await prepareAudioSources(run);
    if (endedCancelled(run)) {
        return;
    }
    if (inlineProjectRoot !== null) {
        requireRenderProject(inlineProjectRoot);
    }
    prepareRenderPlan(run);
    if (inlineProjectRoot !== null) {
        await runRenderToClipExport(run, inlineProjectRoot);
        return;
    }
    if (run.input.draft.mode === 'stems') {
        await runStemsExport(run);
    } else {
        await runMixdownExport(run);
    }
    if (endedCancelled(run)) {
        return;
    }
    await commitExportOutput(run);
    if (!currentSession(run)) {
        return;
    }
    finishExportSuccess(run);
};

export const handleExportRunError = (run: ExportRunContext, error: unknown): void => {
    if (endedCancelled(run) || !currentSession(run)) {
        return;
    }
    const msg = error instanceof Error ? error.message : 'Unknown export error';
    logger.error(new Error('Export failed', { cause: error }));
    const { setters } = run.input;
    setters.setErrorText(run.input.draft.includeWavLoudnessReports ? `Export incomplete: ${msg}` : msg);
    setters.setStatusText('Export failed.');
    setters.setProgress(0);
};

export const cleanupExportRun = async (run: ExportRunContext): Promise<void> => {
    const { setters } = run.input;
    try {
        await run.output?.abort();
    } catch (cleanupError) {
        const message = cleanupError instanceof Error ? cleanupError.message : 'Export cleanup failed.';
        logger.error(new Error('Export cleanup failed', { cause: cleanupError }));
        if (currentSession(run)) {
            setters.setErrorText(message);
        }
    }
    if (currentSession(run) && endedCancelled(run)) {
        setters.setProgress(0);
        setters.setFileName('');
        setters.setStatusText('Export cancelled.');
        run.control.scheduleForSession(run.session, 1500, () => {
            setters.setExporting(false);
        });
    } else if (currentSession(run)) {
        setters.setExporting(false);
    }
    clearActiveExport(run);
};

export const createExportRun = (input: {
    input: ExportDialogSessionInput;
    control: ExportDialogSessionControl;
    session: number;
    cancellation: AbortController;
    activeExport: ActiveExport;
    targetPlan: TargetPlan;
    exportMode: 'mixdown' | 'stems';
    audioContextSnapshot: AudioContext | null;
    loweredRun: LoweredFilesRun;
}): ExportRunContext => {
    const ts = Date.now();
    let canonicalSampleRate = input.input.draft.sampleRate;
    if (input.targetPlan.length > 0) {
        canonicalSampleRate = Math.max(...input.targetPlan.map((target) => target.sampleRate));
    }
    return {
        input: input.input,
        control: input.control,
        session: input.session,
        cancellation: input.cancellation,
        activeExport: input.activeExport,
        targetPlan: input.targetPlan,
        exportMode: input.exportMode,
        audioContextSnapshot: input.audioContextSnapshot,
        loweredRun: input.loweredRun,
        canonicalSampleRate,
        ts,
        baseName: `Sourdaw_${input.input.draft.mode === 'stems' ? 'Stems' : 'Mixdown'}_${ts}`,
        nativeDirPath: null,
        nativeFilePath: null,
        output: undefined,
        committed: false,
        tracks: [],
        modulators: [],
        startBeat: 0,
        durationBeats: 0,
        tail: 0,
        renderShare: 100,
        renderedFraction: 0,
        encodedFraction: 0,
    };
};
