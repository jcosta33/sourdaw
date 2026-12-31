import { type Track } from '#/modules/Arrangement/stores';
import { type ModulationStoreState } from '#/modules/Automation/stores';

import { type streamExport } from '../../useCases/audioExport/streamExport';

import { type DeliveryDraft, type PodcastMetadata } from './exportDialogDraft';
import { type resolveExportDialogTargetPlan } from './exportDialogTargets';
import { type useLoweredFilesNotice } from './useLoweredFilesNotice';

export type ActiveExport = { session: number; cancellation: AbortController };
export type CurrentRef<TValue> = { current: TValue };

export type ExportDialogSessionRefs = {
    openSessionRef: CurrentRef<number>;
    openRef: CurrentRef<boolean>;
    sessionTimersRef: CurrentRef<Set<ReturnType<typeof setTimeout>>>;
    cancelledRef: CurrentRef<boolean>;
    commitStartedRef: CurrentRef<boolean>;
    activeExportRef: CurrentRef<ActiveExport | null>;
};

export type ExportDialogSetters = {
    setExporting: (value: boolean) => void;
    setProgress: (value: number) => void;
    setStatusText: (value: string) => void;
    setErrorText: (value: string) => void;
    setFileName: (value: string) => void;
};

export type ExportDialogDraftSnapshot = {
    mode: 'mixdown' | 'stems' | 'render-to-clip';
    range: 'project' | 'loop' | 'marquee';
    autoTail: boolean;
    tailSeconds: number;
    renderTargetTrackId: string;
    includeWavLoudnessReports: boolean;
    customDraft: DeliveryDraft;
    targetDrafts: Record<string, DeliveryDraft>;
    selectedTargetIds: readonly string[];
    podcastMetadata: PodcastMetadata;
    sampleRate: number | undefined;
};

export type ExportDialogRangeView = {
    loopAvailable: boolean;
    loopStart: number;
    loopEnd: number;
    marqueeSelection: { startBeat: number; endBeat: number } | null;
};

export type ExportDialogSessionInput = {
    draft: ExportDialogDraftSnapshot;
    rangeView: ExportDialogRangeView;
    refs: ExportDialogSessionRefs;
    setters: ExportDialogSetters;
    browserExportUnavailable: boolean;
    lowered: ReturnType<typeof useLoweredFilesNotice>;
    onClose: () => void;
};

export type ExportDialogSessionView = {
    exporting: boolean;
    progress: number;
    statusText: string;
    errorText: string;
    handleCancel: () => void;
    handleClose: () => void;
    handleExport: () => Promise<void>;
};

export type ExportDialogSessionControl = {
    ownsDialog: (session: number) => boolean;
    scheduleForSession: (session: number, delayMs: number, callback: () => void) => void;
};

export type TargetPlan = ReturnType<typeof resolveExportDialogTargetPlan>;
export type StreamExportOutput = Awaited<ReturnType<typeof streamExport>>;
export type LoweredFilesRun = ReturnType<ReturnType<typeof useLoweredFilesNotice>['startExport']>;

export type ExportRunContext = {
    input: ExportDialogSessionInput;
    control: ExportDialogSessionControl;
    session: number;
    cancellation: AbortController;
    activeExport: ActiveExport;
    targetPlan: TargetPlan;
    exportMode: 'mixdown' | 'stems';
    audioContextSnapshot: AudioContext | null;
    loweredRun: LoweredFilesRun;
    canonicalSampleRate: number | undefined;
    ts: number;
    baseName: string;
    nativeDirPath: string | null;
    nativeFilePath: string | null;
    output: StreamExportOutput | undefined;
    committed: boolean;
    tracks: readonly Track[];
    modulators: ModulationStoreState['modulators'];
    startBeat: number;
    durationBeats: number;
    tail: number;
    /** The part of the bar, out of 100, that rendering fills. */
    renderShare: number;
    renderedFraction: number;
    encodedFraction: number;
};
