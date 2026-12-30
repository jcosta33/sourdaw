import { type ReactElement } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawDialogSection } from '#/components/daw/DawDialogSection';
import { DawEyebrowLabel } from '#/components/daw/DawEyebrowLabel';
import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { Button } from '#/components/ui/button';

import { EXPORT_SAMPLE_RATES } from '../../models/ExportSettings';
import { AUDIO_EXPORT_LABELS } from '../../useCases/audioExportLabels';

import { DITHER_OPTIONS, MP3_BIT_RATES, getExportBitDepthLabel } from './exportDialogText';
import { ExportFidelityLoudness } from './ExportFidelityLoudness';
import { resolveExportBitDepths } from './resolveExportBitDepths';
import { type ExportDialogDraftModel } from './useExportDialogDraft';

const OutputChannelsField = ({
    draft,
    exporting,
}: {
    draft: ExportDialogDraftModel;
    exporting: boolean;
}): ReactElement => (
    <div>
        <label className="mb-2 flex" htmlFor="export-output-channels">
            <DawEyebrowLabel size="sm" className="text-foreground">
                {AUDIO_EXPORT_LABELS.outputChannels}
            </DawEyebrowLabel>
        </label>
        <DawCompactSelect
            id="export-output-channels"
            aria-label={AUDIO_EXPORT_LABELS.outputChannels}
            size="md"
            value={draft.channels}
            disabled={exporting}
            onChange={(event) => draft.updateChannels(event.target.value)}
        >
            <option value="1">Mono</option>
            <option value="2">{AUDIO_EXPORT_LABELS.stereo}</option>
        </DawCompactSelect>
    </div>
);

const SampleRateField = ({ draft, exporting }: { draft: ExportDialogDraftModel; exporting: boolean }): ReactElement => (
    <div>
        <DawEyebrowLabel size="sm" className="mb-2 block text-foreground">
            Sample Rate
        </DawEyebrowLabel>
        {draft.activeDraft.settings.sampleRate === 'source' ? (
            <p className="text-dense text-text-tertiary">
                {draft.sampleRate
                    ? `Source rate (${(draft.sampleRate / 1000).toFixed(1)}k)`
                    : 'Source rate unavailable — choose an output rate'}
            </p>
        ) : null}
        <DawKeySlot>
            {EXPORT_SAMPLE_RATES.map((sr) => (
                <Button
                    key={sr}
                    variant="segment"
                    size="sm"
                    onClick={() => draft.updateSampleRate(sr)}
                    aria-pressed={draft.sampleRate === sr}
                    disabled={exporting}
                >
                    {(sr / 1000).toFixed(1)}k
                </Button>
            ))}
        </DawKeySlot>
        {draft.formats.has('opus') ? (
            <p className="mt-1.5 text-dense text-text-tertiary">
                Opus is always 48 kHz, prepared directly from the rendered source. Other formats use the selected rate.
            </p>
        ) : null}
    </div>
);

const BitDepthField = ({ draft, exporting }: { draft: ExportDialogDraftModel; exporting: boolean }): ReactElement => {
    const hasPcmControls = draft.formats.has('wav') || draft.formats.has('flac') || draft.formats.has('mp3');
    const { availableBitDepths, bitDepth: effectiveBitDepth } = resolveExportBitDepths({
        formats: draft.formats,
        selectedBitDepth: draft.bitDepth,
    });
    return (
        <div>
            <DawEyebrowLabel size="sm" className="mb-2 block text-foreground">
                {getExportBitDepthLabel(draft.formats)}
            </DawEyebrowLabel>
            {hasPcmControls ? (
                <DawKeySlot>
                    {availableBitDepths.map((bd) => (
                        <Button
                            key={bd}
                            variant="segment"
                            size="sm"
                            aria-pressed={effectiveBitDepth === bd}
                            onClick={() => draft.updateBitDepth(bd)}
                            disabled={exporting}
                        >
                            {bd}-bit
                        </Button>
                    ))}
                </DawKeySlot>
            ) : (
                <p className="text-dense text-text-tertiary">
                    Vorbis and Opus do not encode a PCM bit depth or dither.
                </p>
            )}
        </div>
    );
};

const DitherField = ({ draft, exporting }: { draft: ExportDialogDraftModel; exporting: boolean }): ReactElement => {
    const hasPcmControls = draft.formats.has('wav') || draft.formats.has('flac') || draft.formats.has('mp3');
    return (
        <div>
            <DawEyebrowLabel size="sm" className="mb-2 block text-foreground">
                Dither
            </DawEyebrowLabel>
            {hasPcmControls ? (
                <DawKeySlot>
                    {DITHER_OPTIONS.map((option) => (
                        <Button
                            key={option.value}
                            variant="segment"
                            size="sm"
                            aria-pressed={draft.dither === option.value}
                            onClick={() => draft.updateDither(option.value)}
                            disabled={exporting}
                        >
                            {option.label}
                        </Button>
                    ))}
                </DawKeySlot>
            ) : null}
            <p className="mt-1.5 text-dense text-text-tertiary">
                {hasPcmControls
                    ? 'Repeatable re-exports the same project to identical bytes. Off skips dither entirely for a bit-exact bounce.'
                    : 'Dither applies to PCM formats; Vorbis and Opus use float input.'}
            </p>
        </div>
    );
};

const Mp3QualityField = ({ draft, exporting }: { draft: ExportDialogDraftModel; exporting: boolean }): ReactElement => (
    <div className="col-span-2">
        <DawEyebrowLabel size="sm" className="mb-2 block text-foreground">
            MP3 Quality
        </DawEyebrowLabel>
        <DawKeySlot>
            {MP3_BIT_RATES.map((br) => (
                <Button
                    key={br}
                    variant="segment"
                    size="sm"
                    aria-pressed={draft.mp3BitRate === br}
                    onClick={() => draft.updateMp3BitRate(br)}
                    disabled={exporting}
                >
                    {br}k
                </Button>
            ))}
        </DawKeySlot>
    </div>
);

export const FidelitySection = ({
    draft,
    exporting,
}: {
    draft: ExportDialogDraftModel;
    exporting: boolean;
}): ReactElement => (
    <DawDialogSection
        title="Fidelity"
        detail="Choose sample rate, bit depth, and compression quality."
        bodyClassName="grid grid-cols-2 items-start gap-x-4 gap-y-8"
    >
        <OutputChannelsField draft={draft} exporting={exporting} />
        <SampleRateField draft={draft} exporting={exporting} />
        <BitDepthField draft={draft} exporting={exporting} />
        <DitherField draft={draft} exporting={exporting} />
        <ExportFidelityLoudness
            normalization={draft.normalization}
            targetLufs={draft.targetLufs}
            ceilingDbTp={draft.ceilingDbTp}
            exporting={exporting}
            onNormalizationChange={draft.updateNormalization}
            onTargetLufsChange={draft.updateTargetLufs}
            onCeilingDbTpChange={draft.updateCeilingDbTp}
        />
        {draft.formats.has('mp3') ? <Mp3QualityField draft={draft} exporting={exporting} /> : null}
    </DawDialogSection>
);
