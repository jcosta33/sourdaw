import { type ReactElement } from 'react';

import { AudioLines, Download, Loader2, Mic } from 'lucide-react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawCompactTextarea } from '#/components/daw/DawCompactTextarea';
import { DawEmptyState } from '#/components/daw/DawEmptyState';
import { DawMicroBadge } from '#/components/daw/DawMicroBadge';
import { DawPluginSectionCard } from '#/components/daw/DawPluginSectionCard';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { KokoroVoiceSelector, AiRenderClipPreview } from '#/modules/BrowserAi/presentations/views';
import { openPreferencesDialog } from '#/modules/WorkspaceShell/useCases';
import { READABLE_WHEN_UNAVAILABLE_CLASS_NAME } from '#/utils/Styles/readableText';

import { type ClipMidiAiActions } from './clipMidiAiActions';
import { QUALITY_OPTIONS, type RenderResult } from './clipMidiAiModel';
import { type ClipMidiAiPanelState } from './useClipMidiAiPanelState';

type ClipMidiAiVocalsSectionProps = {
    panel: ClipMidiAiPanelState;
    actions: ClipMidiAiActions;
};

type ClipMidiAiDownloadProgressProps = {
    label: string;
    progress: number;
    barClassName: string;
};

type ClipMidiAiRenderResultsProps = {
    results: RenderResult[];
};

const ClipMidiAiDownloadProgress = ({
    label,
    progress,
    barClassName,
}: ClipMidiAiDownloadProgressProps): ReactElement => (
    <Stack gap={1.5}>
        <p className="text-[9px] text-muted-foreground">{label}</p>
        <div
            className="w-full h-1 bg-border/40 rounded-full overflow-hidden"
            role="progressbar"
            aria-valuenow={Math.round(progress * 100)}
            aria-valuemin={0}
            aria-valuemax={100}
        >
            <div
                className={`h-full ${barClassName} transition-all`}
                style={{ width: `${Math.round(progress * 100)}%` }}
            />
        </div>
        <p className="text-[9px] text-muted-foreground/60 tabular-nums">{Math.round(progress * 100)}%</p>
    </Stack>
);

const ClipMidiAiRenderResults = ({ results }: ClipMidiAiRenderResultsProps): ReactElement | null => {
    if (results.length === 0) {
        return null;
    }
    return (
        <Stack gap={1} className="pt-1">
            <p className="text-[8px] text-muted-foreground/50 uppercase tracking-wider">Drag onto an audio track</p>
            {results.map((result) => (
                <AiRenderClipPreview
                    key={result.label}
                    audio={result.audio}
                    sampleRate={result.sampleRate}
                    label={result.label}
                    name={result.name}
                />
            ))}
        </Stack>
    );
};

const ClipMidiAiDownloadVoiceEmpty = ({ onDownload }: { onDownload: () => void }): ReactElement => (
    <DawEmptyState
        compact
        title="Download a voice to get started"
        description="Type text and generate a spoken vocal scratch track."
        action={
            <Button
                variant="default"
                size="xs"
                className="h-6 bg-[var(--color-accent-peach)]/(--label-tint-share) hover:bg-[var(--color-accent-peach)]/(--label-tint-hover-share) text-[var(--color-accent-peach)]"
                onClick={onDownload}
            >
                <Download className="size-3 mr-1" aria-hidden="true" />
                Download Voice Model
                <DawMicroBadge tone="muted" className="ml-1.5">
                    ~86 MB
                </DawMicroBadge>
            </Button>
        }
    />
);

const ClipMidiAiSpokenForm = ({ panel, actions }: ClipMidiAiVocalsSectionProps): ReactElement => (
    <Stack gap={2}>
        <Stack gap={1}>
            <label
                htmlFor={`${panel.fieldId}-tts-text`}
                className="text-[9px] text-muted-foreground/70 uppercase tracking-wider"
            >
                Text
            </label>
            <DawCompactTextarea
                id={`${panel.fieldId}-tts-text`}
                value={panel.ttsText}
                onChange={(event) => panel.setTtsText(event.target.value)}
                placeholder="Type lyrics or text…"
                rows={2}
                aria-label="TTS text"
            />
        </Stack>
        <Stack gap={1}>
            <label
                htmlFor={`${panel.fieldId}-tts-voice`}
                className="text-[9px] text-muted-foreground/70 uppercase tracking-wider"
            >
                Voice
            </label>
            <KokoroVoiceSelector
                id={`${panel.fieldId}-tts-voice`}
                value={panel.ttsVoiceId}
                onChange={panel.setTtsVoiceId}
                disabled={panel.isRenderingTts}
            />
        </Stack>
        <Stack gap={1}>
            <label
                htmlFor={`${panel.fieldId}-tts-speed`}
                className="text-[9px] text-muted-foreground/70 uppercase tracking-wider"
            >
                Speed
            </label>
            <DawCompactSelect
                id={`${panel.fieldId}-tts-speed`}
                value={panel.ttsSpeed}
                onChange={(event) => panel.setTtsSpeed(event.target.value)}
                aria-label="Speed"
                className="w-full"
            >
                <option value="0.5">0.5× Slow</option>
                <option value="0.75">0.75×</option>
                <option value="1.0">1.0× Normal</option>
                <option value="1.25">1.25×</option>
                <option value="1.5">1.5× Fast</option>
                <option value="2.0">2.0× Very fast</option>
            </DawCompactSelect>
        </Stack>
        <Button
            variant="default"
            size="xs"
            className="w-full h-6 bg-[var(--color-accent-peach)]/(--label-tint-share) hover:bg-[var(--color-accent-peach)]/(--label-tint-hover-share) text-[var(--color-accent-peach)]"
            onClick={actions.handlePreviewVoice}
            disabled={panel.isRenderingTts || !panel.ttsText.trim()}
        >
            {panel.isRenderingTts ? (
                <>
                    <Loader2 className="size-3 mr-1 animate-spin" aria-hidden="true" />
                    <span className={READABLE_WHEN_UNAVAILABLE_CLASS_NAME}>Rendering…</span>
                </>
            ) : (
                <>
                    <Mic className="size-3 mr-1" aria-hidden="true" /> Render 3 Alternatives
                </>
            )}
        </Button>
        <ClipMidiAiRenderResults results={panel.ttsResults} />
    </Stack>
);

const ClipMidiAiSpokenContent = ({ panel, actions }: ClipMidiAiVocalsSectionProps): ReactElement => {
    if (panel.kokoroStatus === 'downloading') {
        return (
            <ClipMidiAiDownloadProgress
                label="Downloading voice model…"
                progress={panel.kokoroProgress}
                barClassName="bg-[var(--color-accent-peach)]"
            />
        );
    }
    if (panel.kokoroStatus !== 'ready') {
        return <ClipMidiAiDownloadVoiceEmpty onDownload={actions.handleDownloadKokoro} />;
    }
    return <ClipMidiAiSpokenForm panel={panel} actions={actions} />;
};

const ClipMidiAiSungUnavailable = ({ status }: { status: ClipMidiAiPanelState['vocoderStatus'] }): ReactElement => (
    <Stack gap={1.5}>
        <p className="text-[9px] text-muted-foreground/70">
            {status === 'error'
                ? 'Download failed — check your connection and try again.'
                : 'A singing engine is also required to render audio.'}
        </p>
        <DawMicroBadge tone="muted">Unavailable</DawMicroBadge>
    </Stack>
);

const ClipMidiAiSungControls = ({ panel, actions }: ClipMidiAiVocalsSectionProps): ReactElement => (
    <>
        <Button
            variant="default"
            size="xs"
            className="w-full h-6 bg-[var(--color-accent-lavender)]/(--label-tint-share) hover:bg-[var(--color-accent-lavender)]/(--label-tint-hover-share) text-[var(--color-accent-lavender)]"
            onClick={actions.handleRenderSinging}
            disabled={panel.isRenderingSvs}
        >
            {panel.isRenderingSvs ? (
                <>
                    <Loader2 className="size-3 mr-1 animate-spin" aria-hidden="true" />
                    <span className={READABLE_WHEN_UNAVAILABLE_CLASS_NAME}>Rendering…</span>
                </>
            ) : (
                <>
                    <AudioLines className="size-3 mr-1" aria-hidden="true" /> Render 3 Alternatives
                </>
            )}
        </Button>
        <ClipMidiAiRenderResults results={panel.svsResults} />
    </>
);

const ClipMidiAiSungEngineContent = ({ panel, actions }: ClipMidiAiVocalsSectionProps): ReactElement => {
    if (panel.vocoderStatus === 'downloading') {
        return (
            <ClipMidiAiDownloadProgress
                label="Downloading singing engine…"
                progress={panel.vocoderProgress}
                barClassName="bg-[var(--color-accent-lavender)]"
            />
        );
    }
    if (panel.vocoderStatus !== 'ready') {
        return <ClipMidiAiSungUnavailable status={panel.vocoderStatus} />;
    }
    return <ClipMidiAiSungControls panel={panel} actions={actions} />;
};

const ClipMidiAiSungVoiceEmpty = (): ReactElement => (
    <DawEmptyState
        compact
        title="No singing voices downloaded"
        description="Download a singing voice to render your MIDI notes as vocals."
        action={
            <Button
                variant="default"
                size="xs"
                className="h-6 bg-[var(--color-accent-lavender)]/(--label-tint-share) hover:bg-[var(--color-accent-lavender)]/(--label-tint-hover-share) text-[var(--color-accent-lavender)]"
                onClick={openPreferencesDialog}
            >
                <Download className="size-3 mr-1" aria-hidden="true" />
                Browse Singing Voices
                <DawMicroBadge tone="muted" className="ml-1.5">
                    ~150 MB each
                </DawMicroBadge>
            </Button>
        }
    />
);

const ClipMidiAiSungVoiceForm = ({ panel, actions }: ClipMidiAiVocalsSectionProps): ReactElement => (
    <Stack gap={2}>
        <Stack gap={1}>
            <label
                htmlFor={`${panel.fieldId}-voicebank`}
                className="text-[9px] text-muted-foreground/70 uppercase tracking-wider"
            >
                Voice
            </label>
            <DawCompactSelect
                id={`${panel.fieldId}-voicebank`}
                value={panel.selectedVoicebankId}
                onChange={(event) => panel.setSelectedVoicebankId(event.target.value)}
                aria-label="Voicebank"
                className="w-full"
            >
                {panel.voicebanks.map((voicebank) => (
                    <option key={voicebank.id} value={voicebank.id}>
                        {voicebank.name}
                    </option>
                ))}
            </DawCompactSelect>
        </Stack>
        <Stack gap={1}>
            <label
                htmlFor={`${panel.fieldId}-lyrics`}
                className="text-[9px] text-muted-foreground/70 uppercase tracking-wider"
            >
                Lyrics
            </label>
            <DawCompactTextarea
                id={`${panel.fieldId}-lyrics`}
                value={panel.diffSingerLyrics}
                onChange={(event) => panel.setDiffSingerLyrics(event.target.value)}
                placeholder="Type lyrics… (leave blank for la la la)"
                rows={2}
                aria-label="Singing lyrics"
            />
        </Stack>
        <Stack gap={1}>
            <label
                htmlFor={`${panel.fieldId}-quality`}
                className="text-[9px] text-muted-foreground/70 uppercase tracking-wider"
            >
                Quality
            </label>
            <DawCompactSelect
                id={`${panel.fieldId}-quality`}
                value={panel.svsRenderQuality}
                onChange={(event) => {
                    const option = QUALITY_OPTIONS.find((candidate) => candidate.value === event.target.value);
                    if (option) {
                        panel.setSvsRenderQuality(option.value);
                    }
                }}
                aria-label="Render quality"
                className="w-full"
            >
                {QUALITY_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                        {option.label}
                    </option>
                ))}
            </DawCompactSelect>
        </Stack>
        <ClipMidiAiSungEngineContent panel={panel} actions={actions} />
    </Stack>
);

export const ClipMidiAiVocalsSection = ({ panel, actions }: ClipMidiAiVocalsSectionProps): ReactElement | null => {
    if (panel.isUnsupported) {
        return null;
    }
    let vocalContent: ReactElement;
    if (panel.vocalMode === 'spoken') {
        vocalContent = <ClipMidiAiSpokenContent panel={panel} actions={actions} />;
    } else if (panel.voicebanks.length === 0) {
        vocalContent = <ClipMidiAiSungVoiceEmpty />;
    } else {
        vocalContent = <ClipMidiAiSungVoiceForm panel={panel} actions={actions} />;
    }
    return (
        <DawPluginSectionCard
            title="Vocals"
            detail={<Mic className="size-3 text-[var(--color-accent-peach)]" aria-hidden="true" />}
            detailMode="badge"
        >
            <Row align="stretch" gap={1} className="mb-2">
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    aria-pressed={panel.vocalMode === 'spoken'}
                    onClick={() => panel.setVocalMode('spoken')}
                    className={`flex-1 h-5 text-[9px] font-medium rounded transition-colors ${
                        panel.vocalMode === 'spoken'
                            ? 'bg-[var(--color-accent-peach)]/(--label-tint-share) text-[var(--color-accent-peach)]'
                            : 'bg-surface-overlay/50 text-muted-foreground/60 hover:text-muted-foreground'
                    }`}
                >
                    Spoken
                </Button>
                <Button
                    variant="bare"
                    size="bare"
                    type="button"
                    disabled
                    aria-pressed={panel.vocalMode === 'sung'}
                    className="flex-1 h-5 text-[9px] font-medium rounded bg-surface-overlay/30 text-muted-foreground/40"
                    title="Singing synthesis requires an admitted vocoder"
                >
                    Sung unavailable
                </Button>
            </Row>
            {vocalContent}
        </DawPluginSectionCard>
    );
};
