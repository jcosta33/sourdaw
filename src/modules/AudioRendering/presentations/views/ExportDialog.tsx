import { type ReactElement, useEffect, useState, useRef } from 'react';

import { Flame, X, CheckCircle2 } from 'lucide-react';

import { DawCompactCheckbox } from '#/components/daw/DawCompactCheckbox';
import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawDialogBody } from '#/components/daw/DawDialogBody';
import { DawDialogFooter } from '#/components/daw/DawDialogFooter';
import { DawDialogSection } from '#/components/daw/DawDialogSection';
import { DawEyebrowLabel } from '#/components/daw/DawEyebrowLabel';
import { Grid, Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '#/components/ui/dialog';
import { Input } from '#/components/ui/input';
import { logger } from '#/infra/logger/appLogger';
import { useStore } from '#/infra/store/useStore';
import {
    clipSelectionStore,
    defaultClipSelectionState,
    defaultSoloModeState,
    defaultTrackState,
    soloModeStore,
    trackStore,
    type SoloMode,
    type Track,
} from '#/modules/Arrangement/stores';
import { getPluginById } from '#/modules/Arrangement/useCases';
import { defaultEngineRtDiagnosticsState, engineRtDiagnosticsStore } from '#/modules/AudioEngine/stores';
import {
    cancelExport,
    engineSampleRateOf,
    exportStems,
    getAudioContext,
    getAutoDetectedTailSeconds,
    isExportActive,
    renderOffline,
    restoreCachedAudioBuffersFromIdb,
} from '#/modules/AudioEngine/useCases';
import { automationStore, type AutomationLane } from '#/modules/Automation/stores';
import { defaultMidiStoreState, midiStore } from '#/modules/MIDI/stores';
import { defaultExternalPluginTailState, externalPluginTailStore } from '#/modules/PluginHost/stores';
import { refreshExternalPluginTails } from '#/modules/PluginHost/useCases';
import { isNativeProjectRuntimeAvailable } from '#/modules/Project/useCases';
import { listToasterPatternsOutsideArrangement } from '#/modules/Toaster/useCases';
import { transportStore, defaultTransportState } from '#/modules/Transport/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    EXPORT_SAMPLE_RATES,
    MAX_MANUAL_TAIL_SECONDS,
    MIN_EXPORT_TARGET_LUFS,
    MAX_EXPORT_TARGET_LUFS,
    R128_CEILING_DB_TP,
    R128_TARGET_LUFS,
    type ExportDither,
    type ExportFormat,
    type ExportNormalization,
    type Mp3BitRate,
} from '../../models/ExportSettings';
import { applyDeliveryPreset } from '../../useCases/applyDeliveryPreset';
import { selectNativeAudioExportDirectory } from '../../useCases/audioExport/selectNativeAudioExportDirectory';
import { selectNativeAudioExportFile } from '../../useCases/audioExport/selectNativeAudioExportFile';
import { streamExport } from '../../useCases/audioExport/streamExport';
import { validateWavLoudnessReportPlan } from '../../useCases/audioExport/validateWavLoudnessReportPlan';
import { getDeliveryPresets } from '../../useCases/getDeliveryPresets';
import { loadExportSettings } from '../../useCases/loadExportSettings';
import { renderToClip } from '../../useCases/renderToClip';
import { resolveDeliveryTargets } from '../../useCases/resolveDeliveryTargets';
import { saveExportSettings } from '../../useCases/saveExportSettings';

import { deriveStemFileBaseNames } from './deriveStemFileBaseNames';
import { resolveExportBitDepths } from './resolveExportBitDepths';
import { resolveExportDither } from './resolveExportDither';

type ExportMode = 'mixdown' | 'stems' | 'render-to-clip';
type ExportRange = 'project' | 'loop' | 'marquee';
type TailDetectionSnapshot = {
    tracks: readonly Track[];
    soloMode: SoloMode;
    automationLanes: readonly AutomationLane[];
    hostedTailSamplesByInstanceId: Readonly<Record<string, number>>;
    engineSampleRate: number | null;
};

const DEFAULT_EXPORT_TAIL_SECONDS = 2;
const deliveryPresets = getDeliveryPresets();
type DeliveryDraft = { settings: ReturnType<typeof applyDeliveryPreset>; dither: ExportDither };

type ExportDialogProps = {
    open: boolean;
    onClose: () => void;
};

const clearTimers = (timers: Set<ReturnType<typeof setTimeout>>): void => {
    for (const timer of timers) {
        clearTimeout(timer);
    }
    timers.clear();
};

const resolveExportMime = (isZip: boolean, primaryExt: string): string => {
    if (isZip) {
        return 'application/zip';
    }
    if (primaryExt === 'wav') {
        return 'audio/wav';
    }
    if (primaryExt === 'flac') {
        return 'audio/flac';
    }
    if (primaryExt === 'ogg' || primaryExt === 'opus') {
        return 'audio/ogg';
    }
    return 'audio/mpeg';
};

const describeLoudnessReports = (count: number): string | undefined => {
    if (count === 0) {
        return undefined;
    }
    return count === 1 ? '1 WAV loudness report' : `${count} WAV loudness reports`;
};

/**
 * Shows the auto-detected tail, and says when the ceiling decided it.
 *
 * A clamped 60.00 s is indistinguishable from a computed 60.00 s otherwise, and
 * the difference matters: clamped means the render is shorter than the project
 * actually needs, so the export gets cut.
 */
const DetectedTailLabel = ({
    detected,
    minimumSeconds,
}: {
    detected: { seconds: number; clamped: boolean };
    minimumSeconds: number;
}): ReactElement => {
    if (detected.clamped) {
        return (
            <span className="text-[10px] text-amber-400">
                capped at {detected.seconds.toFixed(2)}s — this project needs a longer tail than one export can reserve,
                so it will be cut short
            </span>
        );
    }

    if (detected.seconds < minimumSeconds) {
        return (
            <span className="text-[10px] text-orange-400/70">
                {minimumSeconds.toFixed(2)}s minimum ({detected.seconds.toFixed(2)}s detected)
            </span>
        );
    }

    return <span className="text-[10px] text-orange-400/70">{detected.seconds.toFixed(2)}s detected</span>;
};

const AutoDetectedTailLabel = ({
    honorMuted,
    tracks,
    soloMode,
    automationLanes,
}: {
    honorMuted: boolean;
    tracks: readonly Track[];
    soloMode: SoloMode;
    automationLanes: readonly AutomationLane[];
}): ReactElement => {
    const hostedTails = useStore(externalPluginTailStore, defaultExternalPluginTailState);
    const engineDiagnostics = useStore(engineRtDiagnosticsStore, defaultEngineRtDiagnosticsState);
    const detected = getAutoDetectedTailSeconds({
        tailForDeviceType: (deviceType) => getPluginById(deviceType)?.tail,
        hostedTailSamplesByInstanceId: hostedTails.tailSamplesByInstanceId,
        engineSampleRate: engineSampleRateOf(engineDiagnostics),
        honorMuted,
        tracks,
        soloMode,
        automationLanes,
    });
    return <DetectedTailLabel detected={detected} minimumSeconds={DEFAULT_EXPORT_TAIL_SECONDS} />;
};

export const ExportDialog = ({ open, onClose }: ExportDialogProps): ReactElement => {
    const defaults = loadExportSettings();
    const transport = useStore(transportStore, defaultTransportState);
    const clipSelection = useStore(clipSelectionStore, defaultClipSelectionState);
    const tracksState = useStore(trackStore, defaultTrackState);
    const soloModeState = useStore(soloModeStore, defaultSoloModeState);
    const automation = useStore(automationStore, { lanes: [] });
    const midi = useStore(midiStore, defaultMidiStoreState);
    const [mode, setMode] = useState<ExportMode>('mixdown');
    const [includeWavLoudnessReports, setIncludeWavLoudnessReports] = useState(false);
    const [range, setRange] = useState<ExportRange>('project');
    const [tailSeconds, setTailSeconds] = useState(DEFAULT_EXPORT_TAIL_SECONDS);
    const [autoTail, setAutoTail] = useState(true);
    const [renderTargetTrackId, setRenderTargetTrackId] = useState<string>('new');
    const [customDraft, setCustomDraft] = useState<DeliveryDraft>(() => {
        let initialBitDepth: DeliveryDraft['settings']['bitDepth'] = 24;
        if (defaults.bitDepth === 16) {
            initialBitDepth = 16;
        } else if (defaults.bitDepth === 32) {
            initialBitDepth = 32;
        }
        return {
            settings: {
                formats: [...defaults.formats],
                sampleRate: defaults.sampleRate,
                bitDepth: initialBitDepth,
                channels: defaults.channels ?? 2,
                mp3BitRate: defaults.mp3BitRate,
                normalization: defaults.normalization,
                targetLufs: defaults.targetLufs ?? R128_TARGET_LUFS,
                ceilingDbTp: defaults.ceilingDbTp ?? R128_CEILING_DB_TP,
            },
            dither: defaults.dither,
        };
    });
    const [targetDrafts, setTargetDrafts] = useState<Record<string, DeliveryDraft>>({});
    const [selectedTargetIds, setSelectedTargetIds] = useState<string[]>([]);
    const [deliveryPreset, setDeliveryPreset] = useState('custom');
    const activeTargetId = mode === 'render-to-clip' ? 'custom' : deliveryPreset;
    const activeDraft = activeTargetId === 'custom' ? customDraft : (targetDrafts[activeTargetId] ?? customDraft);
    const { bitDepth, mp3BitRate, normalization, targetLufs, channels, ceilingDbTp } = activeDraft.settings;
    const formats = new Set(activeDraft.settings.formats);
    const dither = activeDraft.dither;
    const sourceRate = getAudioContext()?.sampleRate;
    const sampleRate = activeDraft.settings.sampleRate === 'source' ? sourceRate : activeDraft.settings.sampleRate;
    const activeFactory = deliveryPresets.find((preset) => preset.id === activeTargetId);
    const [podcastMetadata, setPodcastMetadata] = useState({ title: '', artist: '', description: '' });
    const [exporting, setExporting] = useState(false);
    const [progress, setProgress] = useState(0);
    const [statusText, setStatusText] = useState('');
    const [errorText, setErrorText] = useState('');
    // The success auto-close timers must belong to the export session that armed
    // them: the props each timer closes over come from the render that started
    // the export — `open` always true — so a user closing and reopening within
    // the timer window would have the stale timer slam the fresh session shut.
    // The session counter increments on every open transition and again when a
    // session ends (close or unmount); a timer fires only when its session still
    // owns the dialog, and ending the session clears every timer it armed so none
    // outlives the dialog.
    const openSessionRef = useRef(0);
    const openRef = useRef(open);
    openRef.current = open;
    const sessionTimersRef = useRef(new Set<ReturnType<typeof setTimeout>>());
    const sessionOwnsDialog = (session: number) => openSessionRef.current === session && openRef.current;
    const scheduleForSession = (session: number, delayMs: number, callback: () => void) => {
        if (!sessionOwnsDialog(session)) {
            return;
        }
        const timers = sessionTimersRef.current;
        const timer = setTimeout(() => {
            timers.delete(timer);
            if (sessionOwnsDialog(session)) {
                callback();
            }
        }, delayMs);
        timers.add(timer);
    };
    const cancelledRef = useRef(false);
    const commitStartedRef = useRef(false);
    const activeExportRef = useRef<{ session: number; cancellation: AbortController } | null>(null);

    // AppShell keeps this dialog mounted and toggles only `open`, so the last
    // export's progress, status and error would otherwise survive a close — a
    // finished export would reopen with its completion state, and a failure
    // would greet the next session with its stale error box.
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
                if (commitStartedRef.current) {
                    return;
                }
                const cancellation = activeExportRef.current?.cancellation;
                if (cancellation && !cancellation.signal.aborted) {
                    cancelledRef.current = true;
                    cancellation.abort();
                    cancelExport();
                }
            };
        }
        return undefined;
    }, [open]);

    const loopAvailable = transport.loopEnd > transport.loopStart;
    const marqueeAvailable = clipSelection.marqueeSelection !== null;
    const audioTracks = tracksState.tracks.filter((t) => t.kind === 'audio');
    // Session-only Toaster sequencer patterns (ADR 0045) never reach export by
    // themselves — only a `To timeline` bake does — so an active, un-baked
    // pattern is advisory, non-blocking information the musician needs before
    // assuming this export includes it.
    const unbakedToasterPatterns = listToasterPatternsOutsideArrangement({
        tracks: tracksState.tracks,
        notesByClipId: midi.notesByClipId,
    });

    const resolveRange = (tracks: readonly Track[]): { startBeat: number; durationBeats: number } => {
        const projectMaxBeat = Math.max(16, ...tracks.flatMap((t) => t.clips.map((c) => c.endBeat)));
        if (range === 'loop' && loopAvailable) {
            return {
                startBeat: transport.loopStart,
                durationBeats: Math.max(0.0001, transport.loopEnd - transport.loopStart),
            };
        }
        if (range === 'marquee' && clipSelection.marqueeSelection) {
            const sel = clipSelection.marqueeSelection;
            return {
                startBeat: sel.startBeat,
                durationBeats: Math.max(0.0001, sel.endBeat - sel.startBeat),
            };
        }
        return { startBeat: 0, durationBeats: projectMaxBeat };
    };

    // The descriptor lookup happens here because this view sits
    // downstream of both Arrangement and AudioEngine; wiring it inside
    // AudioEngine instead would make the two modules mutually dependent.
    const deviceTailFor = (deviceType: string) => getPluginById(deviceType)?.tail;

    /**
     * `honorMuted` follows the export mode, matching how the strips are built:
     * a mixdown silences muted tracks, a stem set deliberately does not, so a
     * muted track's chain lengthens a stem render but not a mixdown.
     */
    const detectTail = (honorMuted: boolean, snapshot: TailDetectionSnapshot) =>
        getAutoDetectedTailSeconds({
            tailForDeviceType: deviceTailFor,
            hostedTailSamplesByInstanceId: snapshot.hostedTailSamplesByInstanceId,
            engineSampleRate: snapshot.engineSampleRate,
            honorMuted,
            tracks: snapshot.tracks,
            soloMode: snapshot.soloMode,
            automationLanes: snapshot.automationLanes,
        });

    const effectiveTailSeconds = (honorMuted: boolean, snapshot: TailDetectionSnapshot): number => {
        if (!autoTail) {
            return Math.max(0, Math.min(MAX_MANUAL_TAIL_SECONDS, tailSeconds));
        }
        // The estimator already caps the detected tail at its own
        // ceiling. Re-clamping here to a second, lower number is what used to
        // truncate long reverbs back to 30 s.
        return Math.max(DEFAULT_EXPORT_TAIL_SECONDS, detectTail(honorMuted, snapshot).seconds);
    };

    const updateDraft = (settings: DeliveryDraft['settings'], nextDither = dither) => {
        const draft = { settings, dither: nextDither };
        if (activeTargetId !== 'custom') {
            setTargetDrafts((current) => ({ ...current, [activeTargetId]: draft }));
            return;
        }
        setCustomDraft(draft);
        if (typeof settings.sampleRate === 'number') {
            saveExportSettings({
                ...settings,
                formats: [...settings.formats],
                sampleRate: settings.sampleRate,
                dither: nextDither,
            });
        }
    };
    const toggleFormat = (format: ExportFormat) => {
        const next = new Set(formats);
        if (next.has(format) && next.size > 1) {
            next.delete(format);
        } else {
            next.add(format);
        }
        updateDraft({ ...activeDraft.settings, formats: [...next] });
    };
    const updateSampleRate = (rate: number) => updateDraft({ ...activeDraft.settings, sampleRate: rate });
    const updateBitDepth = (depth: number) => {
        if (depth === 16 || depth === 24 || depth === 32) {
            updateDraft({ ...activeDraft.settings, bitDepth: depth });
        }
    };
    const updateMp3BitRate = (rate: Mp3BitRate) => updateDraft({ ...activeDraft.settings, mp3BitRate: rate });
    const updateDither = (value: ExportDither) => updateDraft(activeDraft.settings, value);
    const updateNormalization = (value: ExportNormalization) =>
        updateDraft({ ...activeDraft.settings, normalization: value });
    const updateTargetLufs = (value: number) => {
        if (Number.isFinite(value) && value >= MIN_EXPORT_TARGET_LUFS && value <= MAX_EXPORT_TARGET_LUFS) {
            updateDraft({ ...activeDraft.settings, targetLufs: value });
        }
    };
    const selectDeliveryPreset = (id: string) => {
        if (id === 'custom') {
            setDeliveryPreset(id);
            setSelectedTargetIds([]);
            return;
        }
        const preset = deliveryPresets.find((candidate) => candidate.id === id);
        if (!preset) {
            return;
        }
        setTargetDrafts((current) => ({
            ...current,
            [id]: current[id] ?? { settings: applyDeliveryPreset({ preset }), dither: customDraft.dither },
        }));
        setSelectedTargetIds((current) => (current.includes(id) ? current : [...current, id]));
        setDeliveryPreset(id);
    };
    const toggleDeliveryTarget = (id: string) => {
        if (!selectedTargetIds.includes(id)) {
            selectDeliveryPreset(id);
            return;
        }
        const remaining = selectedTargetIds.filter((selected) => selected !== id);
        setSelectedTargetIds(remaining);
        if (deliveryPreset === id) {
            setDeliveryPreset(remaining[0] ?? 'custom');
        }
    };
    const resetDeliveryTarget = () => {
        if (activeFactory) {
            updateDraft(applyDeliveryPreset({ preset: activeFactory, reset: true }));
        }
    };

    const handleCancel = () => {
        // The Cancel export button stays visible through the cancelled window: a repeat click must
        // not replace "Export cancelled." with "Cancelling export…".
        if (cancelledRef.current || commitStartedRef.current) {
            return;
        }
        cancelledRef.current = true;
        activeExportRef.current?.cancellation.abort();
        cancelExport();
        setStatusText('Cancelling export…');
    };

    const handleClose = () => {
        cancelledRef.current = true;
        if (!commitStartedRef.current) {
            activeExportRef.current?.cancellation.abort();
            cancelExport();
        }
        onClose();
    };
    const handleExport = async () => {
        const session = openSessionRef.current;
        if (activeExportRef.current?.session === session) {
            return;
        }
        setErrorText('');
        const audioContextSnapshot = getAudioContext();
        const exportMode = mode === 'stems' ? 'stems' : 'mixdown';
        let targetPlan: ReturnType<typeof resolveDeliveryTargets> = [];
        try {
            if (mode !== 'render-to-clip') {
                const ids = selectedTargetIds.length > 0 ? selectedTargetIds : ['custom'];
                targetPlan = resolveDeliveryTargets({
                    sourceSampleRate: audioContextSnapshot?.sampleRate,
                    targets: ids.map((id) => {
                        const draft = id === 'custom' ? customDraft : targetDrafts[id];
                        if (!draft) {
                            throw new Error('Delivery target settings are unavailable.');
                        }
                        const settings = {
                            ...draft.settings,
                            bitDepth: resolveExportBitDepths({
                                formats: new Set(draft.settings.formats),
                                selectedBitDepth: draft.settings.bitDepth,
                            }).bitDepth,
                        };
                        let metadata: typeof podcastMetadata | undefined;
                        if (id === 'podcast-rss-mp3') {
                            metadata = {
                                title: podcastMetadata.title,
                                artist: podcastMetadata.artist,
                                description: podcastMetadata.description,
                            };
                        }
                        return {
                            id,
                            name: deliveryPresets.find((preset) => preset.id === id)?.name ?? 'Custom',
                            settings,
                            dither: resolveExportDither(draft.dither),
                            metadata,
                        };
                    }),
                });
                validateWavLoudnessReportPlan({ includeWavLoudnessReports, exportMode, targets: targetPlan });
            }
        } catch (error) {
            setErrorText(error instanceof Error ? error.message : 'Invalid delivery target.');
            setProgress(0);
            return;
        }
        cancelledRef.current = false;
        commitStartedRef.current = false;
        const cancellation = new AbortController();
        const activeExport = { session, cancellation };
        activeExportRef.current = activeExport;
        const clearActiveExport = () => {
            if (activeExportRef.current === activeExport) {
                activeExportRef.current = null;
                commitStartedRef.current = false;
            }
        };
        const canonicalSampleRate =
            targetPlan.length > 0 ? Math.max(...targetPlan.map((target) => target.sampleRate)) : sampleRate;
        const currentSession = () => sessionOwnsDialog(session);
        const destinationBelongsToSession = () => !cancellation.signal.aborted && currentSession();
        const finishCancelledPreparation = () => {
            if (!currentSession()) {
                return;
            }
            setProgress(0);
            setStatusText('Export cancelled.');
            scheduleForSession(session, 1500, () => {
                setExporting(false);
            });
        };
        const ts = Date.now();
        const baseName = `Sourdaw_${mode === 'stems' ? 'Stems' : 'Mixdown'}_${ts}`;

        let nativeDirPath: string | null = null;
        let nativeFilePath: string | null = null;

        let output: Awaited<ReturnType<typeof streamExport>> | undefined;
        const checkCancelled = () => {
            if (cancellation.signal.aborted || !currentSession()) {
                throw new Error('Export cancelled');
            }
        };
        // Acquire writable storage before restoring sources or rendering any PCM.
        if (mode !== 'render-to-clip') {
            try {
                const native = isNativeProjectRuntimeAvailable();
                if (native) {
                    if (
                        mode === 'stems' ||
                        targetPlan.reduce((count, target) => count + target.formats.length, 0) > 1
                    ) {
                        nativeDirPath = await selectNativeAudioExportDirectory();
                        if (!nativeDirPath) {
                            clearActiveExport();
                            return;
                        }
                    } else {
                        nativeFilePath = await selectNativeAudioExportFile({
                            formats: targetPlan[0]!.formats,
                            suggestedName: `${baseName}.${targetPlan[0]!.formats[0] ?? 'wav'}`,
                        });
                        if (!nativeFilePath) {
                            clearActiveExport();
                            return;
                        }
                    }
                }
                if (cancellation.signal.aborted || !currentSession()) {
                    finishCancelledPreparation();
                    clearActiveExport();
                    return;
                }
                const archive =
                    mode === 'stems' || targetPlan.reduce((count, target) => count + target.formats.length, 0) > 1;
                const primaryExt = targetPlan[0]!.formats[0] ?? 'wav';
                const extension = archive ? '.zip' : `.${primaryExt}`;
                setExporting(true);
                setStatusText('Opening export storage...');
                let destination: Parameters<typeof streamExport>[0]['destination'];
                if (native) {
                    destination = {
                        kind: 'native',
                        directoryPath: nativeDirPath ?? undefined,
                        selectedFilePath: nativeFilePath ?? undefined,
                    };
                } else {
                    destination = {
                        kind: 'browser',
                        archive,
                        suggestedName: `${baseName}${extension}`,
                        extension,
                        mime: resolveExportMime(archive, primaryExt),
                    };
                }
                output = await streamExport({
                    destination,
                    targets: targetPlan,
                    checkCancelled,
                    signal: cancellation.signal,
                    includeWavLoudnessReports,
                    exportMode,
                });
                if (cancelledRef.current || !currentSession()) {
                    cancellation.abort();
                }
            } catch (error) {
                if (!currentSession()) {
                    clearActiveExport();
                    return;
                }
                if (cancelledRef.current) {
                    finishCancelledPreparation();
                    clearActiveExport();
                    return;
                }
                if (error instanceof Error && error.name === 'AbortError') {
                    setExporting(false);
                    clearActiveExport();
                    return;
                }
                const message = error instanceof Error ? error.message : 'Export storage is unavailable.';
                setExporting(false);
                setErrorText(message);
                setStatusText('Export failed.');
                setProgress(0);
                notifyUser(message, 'error');
                clearActiveExport();
                return;
            }
        }

        if (!destinationBelongsToSession()) {
            try {
                await output?.abort();
            } catch (cleanupError) {
                logger.error(new Error('Export cleanup failed', { cause: cleanupError }));
            }
            if (cancellation.signal.aborted && currentSession()) {
                finishCancelledPreparation();
            }
            clearActiveExport();
            return;
        }

        // ── 2. PREPARATIONS COMPLETE. START RENDERING AND ENCODING ──
        setExporting(true);
        setProgress(0);
        setStatusText('Preparing export…');

        // Set once the export's last file is being committed: the browser save's close, or the
        // dispatch of the final native write. From then on the export has succeeded and a Cancel no
        // longer decides its outcome, so the export ends in exactly one of the two states.
        let committed = false;
        const endedCancelled = (): boolean => cancellation.signal.aborted && !committed;

        // Every callback a render or encoder calls back into goes through here: work that was past
        // its last checkpoint when Cancel landed still reports, and must not repaint the cancelled state.
        const whileNotCancelled =
            <Args extends unknown[]>(report: (...args: Args) => void) =>
            (...args: Args): void => {
                if (!endedCancelled() && currentSession()) {
                    report(...args);
                }
            };

        try {
            checkCancelled();
            // Restore audio buffers from IndexedDB before rendering.
            // The primary CRDT load path (loadProject → projectCrdtToStores) does not
            // call restoreFromIdb, so on a cold page reload the in-memory cache is empty.
            // This call is idempotent — it skips IDs already in cache — so it is safe
            // to call on every export regardless of how the project was loaded.
            const ctx = audioContextSnapshot;
            if (ctx) {
                // Include current frozen prints with the referenced clip buffers so
                // that frozen tracks keep their sound after a cold reload.
                const exportTracks = trackStore.value?.tracks ?? [];
                const neededIds = exportTracks
                    .flatMap((time) => time.clips.map((context) => context.audioBufferId))
                    .filter((id): id is string => Boolean(id));
                const frozenTracks = exportTracks.filter((track) => track.freezeState?.status === 'frozen');
                const frozenIds = frozenTracks
                    .map((track) => track.freezeState.frozenBufferId)
                    .filter((id): id is string => Boolean(id));
                await restoreCachedAudioBuffersFromIdb({
                    audioContext: ctx,
                    bufferIds: neededIds.length > 0 ? [...neededIds, ...frozenIds] : undefined,
                });
            } else {
                // Engine not yet initialised (pre-first-gesture) — proceed without
                // restore; buffers may already be warm from a previous operation.
                logger.warn(
                    'AudioContext not available during export — skipping IDB restore. Buffers may be incomplete.'
                );
            }

            // The tail is sized from what each hosted plugin reports now: a preset switched
            // after load lengthens a decay the load-time figure would cut off.
            await refreshExternalPluginTails();

            // Cancel only raises the render's flag while a render holds the lock, so one pressed
            // during the restore above is seen here or nowhere: no render may start after it.
            if (endedCancelled()) {
                return;
            }

            const tracks = trackStore.value?.tracks ?? [];
            const tailSnapshot: TailDetectionSnapshot = {
                tracks,
                soloMode: soloModeStore.value?.soloMode ?? defaultSoloModeState.soloMode,
                automationLanes: automationStore.value?.lanes ?? [],
                // Read after the refresh above, so the render sizes from what it just re-read.
                hostedTailSamplesByInstanceId: (externalPluginTailStore.value ?? defaultExternalPluginTailState)
                    .tailSamplesByInstanceId,
                engineSampleRate: engineSampleRateOf(engineRtDiagnosticsStore.value),
            };
            const { startBeat, durationBeats } = resolveRange(tracks);
            // Stems keep muted tracks, so they may need a longer tail than the
            // mixdown of the same project.
            const tail = effectiveTailSeconds(mode !== 'stems', tailSnapshot);
            const serializeAudio = async (
                buffer: Parameters<NonNullable<Parameters<typeof renderOffline>[0]['onRendered']>>[0],
                name: string,
                index: number,
                total: number,
                stemId?: string
            ) => {
                if (!output) {
                    throw new Error('Export storage is unavailable.');
                }
                const passes = targetPlan.flatMap((target) =>
                    target.formats.map((format) => ({ id: target.id, format }))
                );
                await output.writeAudio({
                    source: buffer,
                    name,
                    stemId,
                    onProgress: whileNotCancelled((format, fraction, targetId) => {
                        const pass = passes.findIndex(
                            (candidate) => candidate.id === targetId && candidate.format === format
                        );
                        const target = targetPlan.find((candidate) => candidate.id === targetId)!;
                        setStatusText(`Encoding ${name} — ${target.name} (${format.toUpperCase()})…`);
                        setProgress(((index + (pass + fraction) / passes.length) / total) * 100);
                    }),
                    onLimited: (target) =>
                        notifyUser(
                            `${name} — ${target.name} needed more gain than the ${target.ceilingDbTp} dBTP ceiling allows, ` +
                                `so it was normalized to the ceiling rather than to ${target.targetLufs} LUFS.`,
                            'warning'
                        ),
                });
            };

            // ── ACTUAL PROCESS ORCHESTRATION ──
            if (mode === 'render-to-clip') {
                setStatusText('Rendering clip…');
                const rtcWarnings = new Set<string>();
                const buffer = await renderOffline({
                    durationBeats,
                    startBeat,
                    tailSeconds: tail,
                    sampleRate: canonicalSampleRate,
                    onProgress: whileNotCancelled((frac: number) => {
                        const barPct = frac * 100;
                        setProgress(barPct);
                        if (Math.round(barPct) % 5 === 0) {
                            setStatusText('Rendering clip…');
                        }
                    }),
                    onWarning: whileNotCancelled((msg: string) => {
                        logger.warn(msg);
                        rtcWarnings.add(msg);
                    }),
                });
                if (rtcWarnings.size > 0) {
                    notifyUser(
                        rtcWarnings.size === 1
                            ? `Render warning: ${[...rtcWarnings][0]}`
                            : `Render completed with ${rtcWarnings.size} warnings — check the console for details.`,
                        'warning'
                    );
                }
                if (endedCancelled()) {
                    return;
                }
                const endBeat = startBeat + durationBeats;
                const clipName = `Render ${new Date(ts).toLocaleTimeString()}`;
                const result = renderToClip({
                    targetTrackId: renderTargetTrackId,
                    startBeat,
                    endBeat,
                    tailSeconds: tail,
                    buffer,
                    name: clipName,
                });
                if (!result) {
                    throw new Error('Render to clip: failed to place clip on target track.');
                }
                setProgress(100);
                setStatusText('Clip ready in the timeline.');
                notifyUser('Rendered audio placed as a new clip', 'success');
                scheduleForSession(session, 1500, onClose);
                return;
            }

            if (mode === 'stems') {
                setStatusText('Rendering stems…');
                // Accumulate warnings and emit a single summary toast to avoid notification spam
                const stemWarnings = new Set<string>();
                let stemBaseNames = new Map<string, string>();
                await exportStems({
                    durationBeats,
                    startBeat,
                    tailSeconds: tail,
                    sampleRate: canonicalSampleRate,
                    onStemPlan: (ids) => {
                        stemBaseNames = deriveStemFileBaseNames({ stemTrackIds: ids, orderedTracks: tracks });
                    },
                    onStem: async (trackId, buffer, index, total) => {
                        await serializeAudio(buffer, stemBaseNames.get(trackId) ?? trackId, index, total, trackId);
                    },
                    onProgress: whileNotCancelled((fraction: number) => setProgress(fraction * 100)),
                    onWarning: whileNotCancelled((message: string) => {
                        logger.warn(message);
                        stemWarnings.add(message);
                    }),
                });
                if (stemWarnings.size > 0) {
                    notifyUser(
                        stemWarnings.size === 1
                            ? `Export warning: ${[...stemWarnings][0]}`
                            : `Export completed with ${stemWarnings.size} warnings — check the console for details.`,
                        'warning'
                    );
                }
                if (endedCancelled()) {
                    return;
                }
            } else {
                setStatusText('Rendering mixdown…');
                // Accumulate warnings and emit a single summary toast to avoid notification spam
                const mixWarnings = new Set<string>();
                await renderOffline({
                    onRendered: async (source) => serializeAudio(source, baseName, 0, 1),
                    durationBeats,
                    startBeat,
                    tailSeconds: tail,
                    sampleRate: canonicalSampleRate,
                    onProgress: whileNotCancelled((frac: number) => {
                        const barPct = frac * 60;
                        setProgress(barPct);
                        if (Math.round(barPct) % 5 === 0) {
                            setStatusText('Rendering mixdown…');
                        }
                    }),
                    onWarning: whileNotCancelled((msg: string) => {
                        logger.warn(msg);
                        mixWarnings.add(msg);
                    }),
                });
                if (mixWarnings.size > 0) {
                    notifyUser(
                        mixWarnings.size === 1
                            ? `Export warning: ${[...mixWarnings][0]}`
                            : `Export completed with ${mixWarnings.size} warnings — check the console for details.`,
                        'warning'
                    );
                }
                if (endedCancelled()) {
                    return;
                }
            }

            if (endedCancelled()) {
                return;
            }

            if (output) {
                await output.commit(() => {
                    committed = true;
                    if (activeExportRef.current === activeExport) {
                        commitStartedRef.current = true;
                    }
                });
            }

            if (!currentSession()) {
                return;
            }

            setProgress(100);
            const reports = describeLoudnessReports(output?.reportedFiles() ?? 0);
            if (reports) {
                setStatusText(`Export complete. ${reports} written.`);
                notifyUser(`Audio and ${reports} exported`, 'success');
            } else {
                setStatusText('Export complete.');
                notifyUser('Audio exported', 'success');
            }

            // Auto-close after 2.5s, only if this export's session still owns the dialog
            scheduleForSession(session, 2500, onClose);
        } catch (error) {
            // A Cancel's own failure is reported by the finally below.
            if (!endedCancelled() && currentSession()) {
                const msg = error instanceof Error ? error.message : 'Unknown export error';
                logger.error(new Error('Export failed', { cause: error }));
                // A reported export may stop between a stem and its report; say so rather than imply a clean miss.
                setErrorText(includeWavLoudnessReports && exportMode === 'stems' ? `Export incomplete: ${msg}` : msg);
                setStatusText('Export failed.');
                // Reset the bar so a stale half-filled value doesn't render beside the error box
                setProgress(0);
            }
        } finally {
            try {
                await output?.abort();
            } catch (cleanupError) {
                const message = cleanupError instanceof Error ? cleanupError.message : 'Export cleanup failed.';
                logger.error(new Error('Export cleanup failed', { cause: cleanupError }));
                if (currentSession()) {
                    setErrorText(message);
                }
            }
            // Always unlock the UI. On cancel, delay briefly so the status text is readable.
            if (currentSession() && endedCancelled()) {
                // Every Cancel exit before the commit ends here, whether it threw or returned: the
                // export is reported as cancelled, so the bar must not keep the encoder's last
                // figure, and 100 would show the finished state. All uncommitted files were aborted.
                setProgress(0);
                setStatusText('Export cancelled.');
                scheduleForSession(session, 1500, () => {
                    setExporting(false);
                });
            } else if (currentSession()) {
                // Success or error — both unblock the button immediately.
                // progress===100 drives the Close button state; exporting===false re-enables export.
                setExporting(false);
            }
            clearActiveExport();
        }
    };

    const FORMAT_OPTIONS: { value: ExportFormat; label: string; desc: string }[] = [
        { value: 'wav', label: 'WAV', desc: 'Crisp, lossless' },
        { value: 'mp3', label: 'MP3', desc: 'Lossy crust' },
        { value: 'flac', label: 'FLAC', desc: 'Gluten-free lossless' },
        { value: 'ogg', label: 'Ogg Vorbis', desc: 'Variable quality 4' },
        { value: 'opus', label: 'Opus', desc: '128 kbps VBR · 48 kHz' },
    ];

    const sampleRates = EXPORT_SAMPLE_RATES;
    const hasPcmControls = formats.has('wav') || formats.has('flac') || formats.has('mp3');
    const hasLosslessPcm = formats.has('wav') || formats.has('flac');
    let exportBitDepthLabel = 'Bit Depth';
    if (!hasPcmControls) {
        exportBitDepthLabel = 'Lossy audio';
    } else if (!hasLosslessPcm) {
        exportBitDepthLabel = 'PCM input preference (MP3 uses 16-bit)';
    }
    // Only depths the selected formats can actually deliver are offered (OE-8).
    const { availableBitDepths, bitDepth: effectiveBitDepth } = resolveExportBitDepths({
        formats,
        selectedBitDepth: bitDepth,
    });

    // The status slot is a fixed 40px row for the progress and ready layouts; a
    // failure message wraps to several lines and needs the slot to grow, so the
    // container drops to min-height exactly when this error branch renders.
    const showExportError = !exporting && progress !== 100 && errorText !== '';

    const renderExportStatus = (): ReactElement => {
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
        return (
            <Stack
                justify="center"
                className="h-full text-center text-dense uppercase tracking-widest text-muted-foreground"
            >
                {isNativeProjectRuntimeAvailable() ? 'Ready to export on desktop' : 'Ready to export in browser'}
            </Stack>
        );
    };

    const renderFooter = (): ReactElement => {
        if (exporting) {
            return (
                <Button
                    variant="destructive"
                    size="sm"
                    onClick={handleCancel}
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
                    onClick={handleClose}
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
                    onClick={handleClose}
                    data-testid="export-cancel"
                    className="text-muted-foreground hover:text-foreground"
                >
                    Cancel
                </Button>
                <Button
                    variant="primary"
                    size="sm"
                    onClick={handleExport}
                    data-testid="export-start"
                    disabled={(mode !== 'render-to-clip' && formats.size === 0) || isExportActive()}
                    className="shadow-[0_0_15px_rgba(234,88,12,0.3)] transition-all hover:shadow-[0_0_20px_rgba(249,115,22,0.5)]"
                >
                    <Flame className="mr-1.5 size-3.5 opacity-80" />
                    {mode === 'render-to-clip' ? 'Render to clip' : `Export ${mode}`}
                </Button>
            </>
        );
    };

    return (
        <Dialog
            open={open}
            onOpenChange={(isOpen) => {
                if (!isOpen && !exporting) {
                    handleClose();
                }
            }}
        >
            <DialogContent
                className="max-h-[calc(100vh-2rem)] w-[min(620px,calc(100vw-2rem))] grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden rounded-xl border border-orange-900/40 bg-surface-base p-0 shadow-[0_0_40px_rgba(234,88,12,0.1)] sm:max-w-[620px]"
                showCloseButton={!exporting && progress !== 100}
            >
                <DialogHeader
                    className="relative overflow-hidden px-6 pb-4 pt-6 rounded-t-xl"
                    style={{
                        background: 'linear-gradient(180deg, rgba(120,53,15,0.4) 0%, rgba(10,10,10,1) 100%)',
                        boxShadow: 'inset 0 1px 0 rgba(251,146,60,0.1), inset 0 -1px rgba(251,146,60,0.05)',
                        margin: '-1.5rem -1.5rem 0 -1.5rem',
                    }}
                >
                    <div className="absolute inset-0 bg-[radial-gradient(circle_at_top,_var(--tw-gradient-stops))] from-amber-500/10 via-transparent to-transparent" />
                    <DialogTitle className="relative flex items-center gap-2 text-base font-semibold text-orange-50/90">
                        <Flame className="size-4 text-orange-500" />
                        Export audio
                    </DialogTitle>
                    <p className="mt-0.5 text-xs tracking-wide text-orange-500/70">
                        The Sourdaw bakery — fresh mixes, ready to share.
                    </p>
                </DialogHeader>

                <DawDialogBody scrollable className="gap-4 bg-transparent px-6 py-5 scroll-pb-5">
                    <DawDialogSection tone="warm" title="Export type">
                        <Grid cols={3} gap={2}>
                            <Button
                                variant={mode === 'mixdown' ? 'default' : 'outline'}
                                size="sm"
                                onClick={() => setMode('mixdown')}
                                data-testid="export-mode-mixdown"
                                className={
                                    mode === 'mixdown'
                                        ? 'w-full border-orange-500/30 bg-orange-700/20 text-orange-300 hover:bg-orange-700/30'
                                        : 'w-full border-orange-900/40 text-muted-foreground hover:border-orange-500/20 hover:bg-orange-950/20 hover:text-orange-200'
                                }
                                disabled={exporting}
                                style={mode === 'mixdown' ? { boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.05)' } : {}}
                            >
                                Mixdown <span className="ml-1 text-[10px] opacity-60">(Whole loaf)</span>
                            </Button>
                            <Button
                                variant={mode === 'stems' ? 'default' : 'outline'}
                                size="sm"
                                onClick={() => setMode('stems')}
                                data-testid="export-mode-stems"
                                className={
                                    mode === 'stems'
                                        ? 'w-full border-amber-500/30 bg-amber-700/20 text-amber-300 hover:bg-amber-700/30'
                                        : 'w-full border-orange-900/40 text-muted-foreground hover:border-amber-500/20 hover:bg-amber-950/20 hover:text-amber-200'
                                }
                                disabled={exporting}
                                style={mode === 'stems' ? { boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.05)' } : {}}
                            >
                                Stems <span className="ml-1 text-[10px] opacity-60">(Slices)</span>
                            </Button>
                            <Button
                                variant={mode === 'render-to-clip' ? 'default' : 'outline'}
                                size="sm"
                                onClick={() => setMode('render-to-clip')}
                                className={
                                    mode === 'render-to-clip'
                                        ? 'w-full border-amber-500/30 bg-amber-700/20 text-amber-300 hover:bg-amber-700/30'
                                        : 'w-full border-orange-900/40 text-muted-foreground hover:border-amber-500/20 hover:bg-amber-950/20 hover:text-amber-200'
                                }
                                disabled={exporting}
                                style={
                                    mode === 'render-to-clip'
                                        ? { boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.05)' }
                                        : {}
                                }
                            >
                                Render to clip <span className="ml-1 text-[10px] opacity-60">(Inline)</span>
                            </Button>
                        </Grid>
                    </DawDialogSection>

                    <DawDialogSection tone="warm" title="Render Range">
                        <Stack gap={1.5} role="radiogroup" aria-label="Render range">
                            <RangeRadio
                                label="Whole project"
                                value="project"
                                activeValue={range}
                                onChange={setRange}
                                disabled={exporting}
                            />
                            <RangeRadio
                                label={
                                    loopAvailable
                                        ? `Loop region (beat ${transport.loopStart.toFixed(2)} → ${transport.loopEnd.toFixed(2)})`
                                        : 'Loop region (set a loop first)'
                                }
                                value="loop"
                                activeValue={range}
                                onChange={setRange}
                                disabled={exporting || !loopAvailable}
                            />
                            <RangeRadio
                                label={
                                    marqueeAvailable
                                        ? `Marquee selection (${(clipSelection.marqueeSelection?.endBeat ?? 0) - (clipSelection.marqueeSelection?.startBeat ?? 0)} beats)`
                                        : 'Marquee selection (none)'
                                }
                                value="marquee"
                                activeValue={range}
                                onChange={setRange}
                                disabled={exporting || !marqueeAvailable}
                            />
                        </Stack>
                    </DawDialogSection>

                    <DawDialogSection tone="warm" title="Tail" detail="Extra seconds so reverb/delay can ring out.">
                        <Row gap={3}>
                            <Row gap={2}>
                                <Input
                                    type="number"
                                    min={0}
                                    max={MAX_MANUAL_TAIL_SECONDS}
                                    step={0.1}
                                    value={autoTail ? '' : tailSeconds}
                                    disabled={exporting || autoTail}
                                    onChange={(e) => {
                                        const next = Number(e.target.value);
                                        if (Number.isFinite(next)) {
                                            setTailSeconds(Math.max(0, Math.min(MAX_MANUAL_TAIL_SECONDS, next)));
                                        }
                                    }}
                                    aria-label="Tail seconds"
                                    className="h-auto w-20 rounded-md border border-border-hairline bg-surface-well px-2 py-1 text-xs text-foreground disabled:opacity-40"
                                />
                                <span className="text-dense text-muted-foreground">seconds</span>
                            </Row>
                            <Row as="label" gap={1.5} className="text-compact text-muted-foreground">
                                <DawCompactCheckbox
                                    type="checkbox"
                                    checked={autoTail}
                                    onChange={(e) => setAutoTail(e.target.checked)}
                                    disabled={exporting}
                                    className="accent-orange-500"
                                />
                                Auto-detect
                            </Row>
                            {autoTail ? (
                                <AutoDetectedTailLabel
                                    honorMuted={mode !== 'stems'}
                                    tracks={tracksState.tracks}
                                    soloMode={soloModeState.soloMode}
                                    automationLanes={automation.lanes}
                                />
                            ) : null}
                        </Row>
                    </DawDialogSection>

                    {mode === 'render-to-clip' ? (
                        <DawDialogSection
                            tone="warm"
                            title="Target Track"
                            detail="Where to place the rendered audio clip."
                        >
                            <DawCompactSelect
                                value={renderTargetTrackId}
                                onChange={(e) => setRenderTargetTrackId(e.target.value)}
                                disabled={exporting}
                                aria-label="Target track"
                                className="w-full rounded-md border border-border-hairline bg-surface-well px-2 py-1.5 text-xs text-foreground"
                            >
                                <option value="new">New audio track</option>
                                {audioTracks.map((t) => (
                                    <option key={t.id} value={t.id}>
                                        {t.name || t.id}
                                    </option>
                                ))}
                            </DawCompactSelect>
                        </DawDialogSection>
                    ) : null}

                    {mode !== 'render-to-clip' ? (
                        <DawDialogSection tone="warm" title="Delivery targets">
                            <DawCompactSelect
                                aria-label="Delivery preset"
                                value={deliveryPreset}
                                disabled={exporting}
                                onChange={(event) => selectDeliveryPreset(event.target.value)}
                            >
                                <option value="custom">Custom</option>
                                {deliveryPresets.map((preset) => (
                                    <option key={preset.id} value={preset.id}>
                                        {preset.name}
                                    </option>
                                ))}
                            </DawCompactSelect>
                            <Stack gap={2} className="mt-2">
                                {deliveryPresets.map((preset) => (
                                    <Row as="label" key={preset.id} gap={2} className="text-dense">
                                        <DawCompactCheckbox
                                            aria-label={`Export ${preset.name}`}
                                            checked={selectedTargetIds.includes(preset.id)}
                                            disabled={exporting}
                                            onChange={() => toggleDeliveryTarget(preset.id)}
                                        />
                                        <span>{preset.name}</span>
                                    </Row>
                                ))}
                            </Stack>
                            {activeFactory ? (
                                <>
                                    <p className="mt-2 text-dense text-muted-foreground">{activeFactory.description}</p>
                                    <Button
                                        type="button"
                                        variant="ghost"
                                        size="sm"
                                        disabled={exporting}
                                        onClick={resetDeliveryTarget}
                                    >
                                        Reset this target
                                    </Button>
                                </>
                            ) : null}
                            <p className="mt-2 text-dense text-muted-foreground">
                                {channels === 2 ? 'Stereo (2 channels)' : 'Mono (1 channel)'}
                            </p>
                            {deliveryPreset === 'podcast-rss-mp3' ? (
                                <Stack gap={2}>
                                    <p className="text-dense text-muted-foreground">
                                        Loudness and peak targets apply before encoding. MP3 encoding can alter peaks.
                                    </p>
                                    <Input
                                        aria-label="Episode title"
                                        placeholder="Episode title"
                                        disabled={exporting}
                                        value={podcastMetadata.title}
                                        onChange={(event) =>
                                            setPodcastMetadata({ ...podcastMetadata, title: event.target.value })
                                        }
                                    />
                                    <Input
                                        aria-label="Artist"
                                        placeholder="Artist"
                                        disabled={exporting}
                                        value={podcastMetadata.artist}
                                        onChange={(event) =>
                                            setPodcastMetadata({ ...podcastMetadata, artist: event.target.value })
                                        }
                                    />
                                    <Input
                                        aria-label="Description"
                                        placeholder="Description"
                                        disabled={exporting}
                                        value={podcastMetadata.description}
                                        onChange={(event) =>
                                            setPodcastMetadata({ ...podcastMetadata, description: event.target.value })
                                        }
                                    />
                                </Stack>
                            ) : null}
                        </DawDialogSection>
                    ) : null}

                    {mode !== 'render-to-clip' ? (
                        <>
                            <DawDialogSection
                                tone="warm"
                                title="Loudness reports"
                                detail="Stems, WAV only: a .loudness.json beside each stem measures the exact file written."
                            >
                                <Row as="label" gap={2} className="text-dense">
                                    <DawCompactCheckbox
                                        aria-label="WAV loudness reports"
                                        checked={includeWavLoudnessReports}
                                        disabled={exporting}
                                        onChange={(event) => setIncludeWavLoudnessReports(event.target.checked)}
                                    />
                                    <span>WAV loudness reports</span>
                                </Row>
                            </DawDialogSection>

                            <DawDialogSection tone="warm" title="Ingredients">
                                <Grid cols={3} gap={2}>
                                    {FORMAT_OPTIONS.map((freq) => {
                                        const active = formats.has(freq.value);
                                        return (
                                            <Button
                                                variant="bare"
                                                size="bare"
                                                type="button"
                                                key={freq.value}
                                                data-testid={`export-format-${freq.value}`}
                                                className={`flex-col items-stretch justify-start gap-0 whitespace-normal rounded-lg border px-3 py-2.5 text-left transition-all ${
                                                    active
                                                        ? 'border-primary/50 bg-primary/10 shadow-[inset_0_1px_0_var(--color-light-edge)]'
                                                        : 'border-border-hairline bg-surface-panel hover:border-border hover:bg-surface-raised'
                                                }`}
                                                onClick={() => toggleFormat(freq.value)}
                                                role="checkbox"
                                                aria-checked={active}
                                                disabled={exporting}
                                            >
                                                <div
                                                    className={`min-w-0 text-sm font-semibold ${active ? 'text-primary' : 'text-text-secondary'}`}
                                                >
                                                    {freq.label}
                                                </div>
                                                <div className="mt-0.5 min-w-0 text-[10px] text-text-secondary">
                                                    {freq.desc}
                                                </div>
                                            </Button>
                                        );
                                    })}
                                </Grid>
                            </DawDialogSection>

                            <DawDialogSection
                                tone="warm"
                                title="Fidelity"
                                detail="Choose sample rate, bit depth, and compression quality."
                                bodyClassName="grid grid-cols-2 items-start gap-4"
                            >
                                <div className="rounded-lg border border-border-hairline bg-surface-well/50 p-3">
                                    <label
                                        className="text-dense text-muted-foreground"
                                        htmlFor="export-output-channels"
                                    >
                                        Output channels
                                    </label>
                                    <DawCompactSelect
                                        id="export-output-channels"
                                        aria-label="Output channels"
                                        value={channels}
                                        disabled={exporting}
                                        onChange={(event) =>
                                            updateDraft({
                                                ...activeDraft.settings,
                                                channels: event.target.value === '1' ? 1 : 2,
                                            })
                                        }
                                    >
                                        <option value="1">Mono</option>
                                        <option value="2">Stereo</option>
                                    </DawCompactSelect>
                                </div>
                                <div className="rounded-lg border border-border-hairline bg-surface-well/50 p-3">
                                    <DawEyebrowLabel
                                        size="sm"
                                        className="mb-2 block font-bold tracking-widest text-muted-foreground/70"
                                    >
                                        Sample Rate
                                    </DawEyebrowLabel>
                                    {activeDraft.settings.sampleRate === 'source' ? (
                                        <p className="text-dense text-muted-foreground">
                                            {sampleRate
                                                ? `Source rate (${(sampleRate / 1000).toFixed(1)}k)`
                                                : 'Source rate unavailable — choose an output rate'}
                                        </p>
                                    ) : null}
                                    <Row align="stretch" wrap gap={1}>
                                        {sampleRates.map((sr) => (
                                            <Button
                                                key={sr}
                                                variant="ghost"
                                                size="sm"
                                                className={`h-6 rounded-md px-2 text-[10px] ${
                                                    sampleRate === sr
                                                        ? 'bg-surface-raised text-foreground font-medium shadow-sm'
                                                        : 'text-muted-foreground hover:bg-surface-panel hover:text-foreground'
                                                }`}
                                                onClick={() => updateSampleRate(sr)}
                                                aria-pressed={sampleRate === sr}
                                                disabled={exporting}
                                            >
                                                {(sr / 1000).toFixed(1)}k
                                            </Button>
                                        ))}
                                    </Row>
                                    {formats.has('opus') ? (
                                        <p className="mt-1.5 text-dense text-muted-foreground/70">
                                            Opus is always 48 kHz, prepared directly from the rendered source. Other
                                            formats use the selected rate.
                                        </p>
                                    ) : null}
                                </div>

                                <div className="rounded-lg border border-border-hairline bg-surface-well/50 p-3">
                                    <DawEyebrowLabel
                                        size="sm"
                                        className="mb-2 block font-bold tracking-widest text-muted-foreground/70"
                                    >
                                        {exportBitDepthLabel}
                                    </DawEyebrowLabel>
                                    <Row align="stretch" wrap gap={1}>
                                        {(hasPcmControls ? availableBitDepths : []).map((bd) => (
                                            <Button
                                                key={bd}
                                                variant="ghost"
                                                size="sm"
                                                className={`h-6 rounded-md px-2 text-[10px] ${
                                                    effectiveBitDepth === bd
                                                        ? 'bg-surface-raised text-foreground font-medium shadow-sm'
                                                        : 'text-muted-foreground hover:bg-surface-panel hover:text-foreground'
                                                }`}
                                                onClick={() => updateBitDepth(bd)}
                                                disabled={exporting}
                                            >
                                                {bd}-bit
                                            </Button>
                                        ))}
                                    </Row>
                                    {!hasPcmControls ? (
                                        <p>Vorbis and Opus do not encode a PCM bit depth or dither.</p>
                                    ) : null}
                                </div>

                                <div className="rounded-lg border border-border-hairline bg-surface-well/50 p-3">
                                    <DawEyebrowLabel
                                        size="sm"
                                        className="mb-2 block font-bold tracking-widest text-muted-foreground/70"
                                    >
                                        Dither
                                    </DawEyebrowLabel>
                                    <Row align="stretch" wrap gap={1}>
                                        {(hasPcmControls
                                            ? ([
                                                  { value: 'random', label: 'Random' },
                                                  { value: 'seeded', label: 'Repeatable' },
                                                  { value: 'none', label: 'Off' },
                                              ] as const)
                                            : []
                                        ).map((option) => (
                                            <Button
                                                key={option.value}
                                                variant="ghost"
                                                size="sm"
                                                className={`h-6 rounded-md px-2 text-[10px] ${
                                                    dither === option.value
                                                        ? 'bg-surface-raised text-foreground font-medium shadow-sm'
                                                        : 'text-muted-foreground hover:bg-surface-panel hover:text-foreground'
                                                }`}
                                                onClick={() => updateDither(option.value)}
                                                disabled={exporting}
                                            >
                                                {option.label}
                                            </Button>
                                        ))}
                                    </Row>
                                    <p className="mt-1.5 text-dense text-muted-foreground/70">
                                        {hasPcmControls
                                            ? 'Repeatable re-exports the same project to identical bytes. Off skips dither entirely for a bit-exact bounce.'
                                            : 'Dither applies to PCM formats; Vorbis and Opus use float input.'}
                                    </p>
                                </div>

                                <div className="col-span-2 rounded-lg border border-border-hairline bg-surface-well/50 p-3">
                                    <DawEyebrowLabel
                                        size="sm"
                                        className="mb-2 block font-bold tracking-widest text-muted-foreground/70"
                                    >
                                        Loudness
                                    </DawEyebrowLabel>
                                    <Row align="stretch" wrap gap={1}>
                                        {(
                                            [
                                                { value: 'off', label: 'As mixed' },
                                                { value: 'r128', label: `${targetLufs} LUFS` },
                                            ] as const
                                        ).map((option) => (
                                            <Button
                                                key={option.value}
                                                variant="ghost"
                                                size="sm"
                                                className={`h-6 rounded-md px-2 text-[10px] ${
                                                    normalization === option.value
                                                        ? 'bg-surface-raised text-foreground font-medium shadow-sm'
                                                        : 'text-muted-foreground hover:bg-surface-panel hover:text-foreground'
                                                }`}
                                                onClick={() => updateNormalization(option.value)}
                                                disabled={exporting}
                                            >
                                                {option.label}
                                            </Button>
                                        ))}
                                    </Row>
                                    <div className="mt-3 grid gap-3 sm:grid-cols-2">
                                        {normalization === 'r128' ? (
                                            <div className="min-w-0">
                                                <label
                                                    htmlFor="export-target-loudness"
                                                    className="mb-1 block text-dense text-muted-foreground"
                                                >
                                                    Target loudness
                                                </label>
                                                <div className="flex items-center gap-2">
                                                    <Input
                                                        id="export-target-loudness"
                                                        className="flex-1"
                                                        type="number"
                                                        min={MIN_EXPORT_TARGET_LUFS}
                                                        max={MAX_EXPORT_TARGET_LUFS}
                                                        step={0.1}
                                                        value={targetLufs}
                                                        disabled={exporting}
                                                        aria-describedby="export-target-loudness-unit export-loudness-help"
                                                        onChange={(event) =>
                                                            updateTargetLufs(Number(event.target.value))
                                                        }
                                                    />
                                                    <span
                                                        id="export-target-loudness-unit"
                                                        className="shrink-0 text-dense text-muted-foreground"
                                                    >
                                                        LUFS
                                                    </span>
                                                </div>
                                            </div>
                                        ) : null}
                                        <div className="min-w-0">
                                            <label
                                                htmlFor="export-true-peak-ceiling"
                                                className="mb-1 block text-dense text-muted-foreground"
                                            >
                                                True peak ceiling
                                            </label>
                                            <div className="flex items-center gap-2">
                                                <Input
                                                    id="export-true-peak-ceiling"
                                                    className="flex-1"
                                                    type="number"
                                                    min={-20}
                                                    max={0}
                                                    step={0.1}
                                                    value={ceilingDbTp}
                                                    disabled={exporting}
                                                    aria-describedby="export-true-peak-ceiling-unit export-loudness-help"
                                                    onChange={(event) => {
                                                        // An emptied field is not 0 dBTP; keep the last ceiling.
                                                        if (event.target.value === '') {
                                                            return;
                                                        }
                                                        const value = Number(event.target.value);
                                                        if (Number.isFinite(value) && value >= -20 && value <= 0) {
                                                            updateDraft({
                                                                ...activeDraft.settings,
                                                                ceilingDbTp: value,
                                                            });
                                                        }
                                                    }}
                                                />
                                                <span
                                                    id="export-true-peak-ceiling-unit"
                                                    className="shrink-0 text-dense text-muted-foreground"
                                                >
                                                    dBTP
                                                </span>
                                            </div>
                                        </div>
                                    </div>
                                    <p id="export-loudness-help" className="mt-2 text-dense text-muted-foreground/70">
                                        {normalization === 'r128'
                                            ? `Measures programme loudness and inter-sample peaks, then applies one gain to reach ${targetLufs} LUFS without exceeding ${ceilingDbTp} dBTP.`
                                            : 'No loudness gain is applied in As mixed. The true peak ceiling applies only when loudness normalization is selected.'}
                                    </p>
                                </div>

                                {formats.has('mp3') ? (
                                    <div className="col-span-2 rounded-lg border border-border-hairline bg-surface-well/50 p-3">
                                        <DawEyebrowLabel
                                            size="sm"
                                            className="mb-2 block font-bold tracking-widest text-muted-foreground/70"
                                        >
                                            MP3 Quality
                                        </DawEyebrowLabel>
                                        <Row align="stretch" wrap gap={1}>
                                            {([96, 128, 192, 320] as Mp3BitRate[]).map((br) => (
                                                <Button
                                                    key={br}
                                                    variant="ghost"
                                                    size="sm"
                                                    className={`h-6 rounded-md px-2 text-[10px] ${
                                                        mp3BitRate === br
                                                            ? 'bg-surface-raised text-foreground font-medium shadow-sm'
                                                            : 'text-muted-foreground hover:bg-surface-panel hover:text-foreground'
                                                    }`}
                                                    onClick={() => updateMp3BitRate(br)}
                                                    disabled={exporting}
                                                >
                                                    {br}k
                                                </Button>
                                            ))}
                                        </Row>
                                    </div>
                                ) : null}
                            </DawDialogSection>
                        </>
                    ) : null}

                    <DawDialogSection
                        tone="warm"
                        title="Export status"
                        detail={isNativeProjectRuntimeAvailable() ? 'Ready on desktop' : 'Ready in browser'}
                    >
                        <div className={showExportError ? 'min-h-10' : 'h-10'}>{renderExportStatus()}</div>
                    </DawDialogSection>

                    {unbakedToasterPatterns.length > 0 ? (
                        <Stack gap={1.5}>
                            {unbakedToasterPatterns.map((entry) => (
                                <Row
                                    key={`${entry.trackId}-${entry.deviceName}`}
                                    role="status"
                                    className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-300"
                                >
                                    Toaster &quot;{entry.deviceName}&quot; on &quot;{entry.trackName}&quot; has a
                                    sequencer pattern that is not in the arrangement. Use To timeline on the device to
                                    include it in the export.
                                </Row>
                            ))}
                        </Stack>
                    ) : null}
                </DawDialogBody>

                <DawDialogFooter tone="warm" align="end" className="px-6">
                    {renderFooter()}
                </DawDialogFooter>
            </DialogContent>
        </Dialog>
    );
};

type RangeRadioProps = {
    label: string;
    value: ExportRange;
    activeValue: ExportRange;
    disabled: boolean;
    onChange: (value: ExportRange) => void;
};

const RangeRadio = ({ label, value, activeValue, disabled, onChange }: RangeRadioProps): ReactElement => {
    const active = activeValue === value;
    return (
        <label
            className={`flex cursor-pointer items-center gap-2 rounded-md border px-2 py-1.5 text-compact transition-all ${
                active
                    ? 'border-orange-500/30 bg-orange-950/40 text-orange-200'
                    : 'border-border-hairline bg-surface-raised text-muted-foreground hover:border-border hover:text-foreground'
            } ${disabled ? 'cursor-not-allowed opacity-40' : ''}`}
        >
            <input
                type="radio"
                name="export-range"
                value={value}
                checked={active}
                disabled={disabled}
                onChange={() => onChange(value)}
                className="accent-orange-500"
            />
            {label}
        </label>
    );
};
