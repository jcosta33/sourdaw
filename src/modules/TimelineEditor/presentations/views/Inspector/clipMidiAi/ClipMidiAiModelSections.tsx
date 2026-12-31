import { type ReactElement } from 'react';

import { Cpu, Download, Loader2, Music, Sparkles } from 'lucide-react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawEmptyState } from '#/components/daw/DawEmptyState';
import { DawPluginSectionCard } from '#/components/daw/DawPluginSectionCard';
import { Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { AiRenderClipPreview } from '#/modules/BrowserAi/presentations/views';
import { openPreferencesDialog } from '#/modules/WorkspaceShell/useCases';
import { READABLE_WHEN_UNAVAILABLE_CLASS_NAME } from '#/utils/Styles/readableText';

import { type ClipMidiAiActions } from './clipMidiAiActions';
import { type ClipMidiAiPanelState } from './useClipMidiAiPanelState';

type ClipMidiAiSectionProps = {
    panel: ClipMidiAiPanelState;
    actions: ClipMidiAiActions;
};

const variationsButtonLabel = (isGeneratingVariations: boolean, variationTokenCount: number): string => {
    if (!isGeneratingVariations) {
        return 'Generate';
    }
    if (variationTokenCount > 0) {
        return `Streaming… ${String(variationTokenCount)} chars`;
    }
    return 'Generating…';
};

export const ClipMidiAiVariationsSection = ({ panel, actions }: ClipMidiAiSectionProps): ReactElement => (
    <DawPluginSectionCard
        title="AI Variations"
        detail={<Music className="size-3 text-[var(--color-accent-lavender)]" aria-hidden="true" />}
        detailMode="badge"
    >
        <p className="text-[9px] text-muted-foreground leading-relaxed mb-2">
            Generate 3 musical variations (rhythm, passing notes, simplification). Placed after this clip, muted by
            default.
        </p>
        <Button
            variant="default"
            size="xs"
            className="w-full h-6 bg-[var(--color-accent-lavender)]/(--label-tint-share) hover:bg-[var(--color-accent-lavender)]/(--label-tint-hover-share) text-[var(--color-accent-lavender)]"
            onClick={actions.handleGenerateVariations}
            disabled={panel.isGeneratingVariations}
        >
            {panel.isGeneratingVariations ? (
                <>
                    <Loader2 className="size-3 mr-1 animate-spin" aria-hidden="true" />
                    <span className={READABLE_WHEN_UNAVAILABLE_CLASS_NAME}>
                        {variationsButtonLabel(panel.isGeneratingVariations, panel.variationTokenCount)}
                    </span>
                </>
            ) : (
                <>
                    <Sparkles className="size-3 mr-1" aria-hidden="true" /> Generate
                </>
            )}
        </Button>
    </DawPluginSectionCard>
);

const ClipMidiAiInstrumentEmpty = (): ReactElement => (
    <DawEmptyState
        compact
        title="Download an instrument to get started"
        description="Get a DDSP instrument from AI Model Manager to render this MIDI clip."
        action={
            <Button
                variant="default"
                size="xs"
                className="h-6 bg-[var(--color-accent-cyan)]/(--label-tint-share) hover:bg-[var(--color-accent-cyan)]/(--label-tint-hover-share) text-[var(--color-accent-cyan)]"
                onClick={openPreferencesDialog}
            >
                <Download className="size-3 mr-1" aria-hidden="true" />
                Browse Instruments
            </Button>
        }
    />
);

const ClipMidiAiInstrumentForm = ({ panel, actions }: ClipMidiAiSectionProps): ReactElement => (
    <Stack gap={2}>
        <DawCompactSelect
            value={panel.selectedDdspInstrument?.id ?? ''}
            onChange={(event) => panel.setDdspInstrumentId(event.target.value)}
            aria-label="DDSP instrument"
            className="w-full"
        >
            {panel.readyDdspInstruments.map((instrument) => (
                <option key={instrument.id} value={instrument.id}>
                    {instrument.name}
                </option>
            ))}
        </DawCompactSelect>
        <Button
            variant="default"
            size="xs"
            className="w-full h-6 bg-[var(--color-accent-cyan)]/(--label-tint-share) hover:bg-[var(--color-accent-cyan)]/(--label-tint-hover-share) text-[var(--color-accent-cyan)]"
            onClick={actions.handleRenderDdsp}
            disabled={panel.isRenderingDdsp}
        >
            {panel.isRenderingDdsp ? (
                <>
                    <Loader2 className="size-3 mr-1 animate-spin" aria-hidden="true" />
                    <span className={READABLE_WHEN_UNAVAILABLE_CLASS_NAME}>Rendering…</span>
                </>
            ) : (
                <>
                    <Cpu className="size-3 mr-1" aria-hidden="true" /> Render Instrument
                </>
            )}
        </Button>
        {panel.ddspResult ? (
            <AiRenderClipPreview
                audio={panel.ddspResult.audio}
                sampleRate={panel.ddspResult.sampleRate}
                label={panel.ddspResult.label}
                name={panel.ddspResult.name}
            />
        ) : null}
    </Stack>
);

export const ClipMidiAiInstrumentSection = ({ panel, actions }: ClipMidiAiSectionProps): ReactElement | null => {
    if (panel.isUnsupported) {
        return null;
    }
    return (
        <DawPluginSectionCard
            title="Instrument"
            detail={<Cpu className="size-3 text-[var(--color-accent-cyan)]" aria-hidden="true" />}
            detailMode="badge"
        >
            {panel.readyDdspInstruments.length === 0 ? (
                <ClipMidiAiInstrumentEmpty />
            ) : (
                <ClipMidiAiInstrumentForm panel={panel} actions={actions} />
            )}
        </DawPluginSectionCard>
    );
};
