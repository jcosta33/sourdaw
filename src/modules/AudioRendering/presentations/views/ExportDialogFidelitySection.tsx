import { type ReactElement } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawDialogSection } from '#/components/daw/DawDialogSection';
import { DawEyebrowLabel } from '#/components/daw/DawEyebrowLabel';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';

import { EXPORT_SAMPLE_RATES } from '../../models/ExportSettings';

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
    <div className="rounded-lg border border-border-hairline bg-surface-well/50 p-3">
        <label className="text-dense text-muted-foreground" htmlFor="export-output-channels">
            Output channels
        </label>
        <DawCompactSelect
            id="export-output-channels"
            aria-label="Output channels"
            value={draft.channels}
            disabled={exporting}
            onChange={(event) => draft.updateChannels(event.target.value)}
        >
            <option value="1">Mono</option>
            <option value="2">Stereo</option>
        </DawCompactSelect>
    </div>
);

const SampleRateField = ({ draft, exporting }: { draft: ExportDialogDraftModel; exporting: boolean }): ReactElement => (
    <div className="rounded-lg border border-border-hairline bg-surface-well/50 p-3">
        <DawEyebrowLabel size="sm" className="mb-2 block font-bold tracking-widest text-muted-foreground/70">
            Sample Rate
        </DawEyebrowLabel>
        {draft.activeDraft.settings.sampleRate === 'source' ? (
            <p className="text-dense text-muted-foreground">
                {draft.sampleRate
                    ? `Source rate (${(draft.sampleRate / 1000).toFixed(1)}k)`
                    : 'Source rate unavailable — choose an output rate'}
            </p>
        ) : null}
        <Row align="stretch" wrap gap={1}>
            {EXPORT_SAMPLE_RATES.map((sr) => (
                <Button
                    key={sr}
                    variant="ghost"
                    size="sm"
                    className={`h-6 rounded-md px-2 text-[10px] ${
                        draft.sampleRate === sr
                            ? 'bg-surface-raised text-foreground font-medium shadow-sm'
                            : 'text-muted-foreground hover:bg-surface-panel hover:text-foreground'
                    }`}
                    onClick={() => draft.updateSampleRate(sr)}
                    aria-pressed={draft.sampleRate === sr}
                    disabled={exporting}
                >
                    {(sr / 1000).toFixed(1)}k
                </Button>
            ))}
        </Row>
        {draft.formats.has('opus') ? (
            <p className="mt-1.5 text-dense text-muted-foreground/70">
                Opus is always 48 kHz, prepared directly from the rendered source. Other formats use the selected rate.
            </p>
        ) : null}
    </div>
);

const BitDepthField = ({ draft, exporting }: { draft: ExportDialogDraftModel; exporting: boolean }): ReactElement => {
    const hasPcmControls = draft.formats.has('wav') || draft.formats.has('flac') || draft.formats.has('mp3');
    const { availableBitDepths, bitDepth } = resolveExportBitDepths({
        formats: draft.formats,
        selectedBitDepth: draft.bitDepth,
    });
    return (
        <div className="rounded-lg border border-border-hairline bg-surface-well/50 p-3">
            <DawEyebrowLabel size="sm" className="mb-2 block font-bold tracking-widest text-muted-foreground/70">
                {getExportBitDepthLabel(draft.formats)}
            </DawEyebrowLabel>
            <Row align="stretch" wrap gap={1}>
                {(hasPcmControls ? availableBitDepths : []).map((bd) => (
                    <Button
                        key={bd}
                        variant="ghost"
                        size="sm"
                        className={`h-6 rounded-md px-2 text-[10px] ${
                            bitDepth === bd
                                ? 'bg-surface-raised text-foreground font-medium shadow-sm'
                                : 'text-muted-foreground hover:bg-surface-panel hover:text-foreground'
                        }`}
                        onClick={() => draft.updateBitDepth(bd)}
                        disabled={exporting}
                    >
                        {bd}-bit
                    </Button>
                ))}
            </Row>
            {!hasPcmControls ? <p>Vorbis and Opus do not encode a PCM bit depth or dither.</p> : null}
        </div>
    );
};

const DitherField = ({ draft, exporting }: { draft: ExportDialogDraftModel; exporting: boolean }): ReactElement => {
    const hasPcmControls = draft.formats.has('wav') || draft.formats.has('flac') || draft.formats.has('mp3');
    return (
        <div className="rounded-lg border border-border-hairline bg-surface-well/50 p-3">
            <DawEyebrowLabel size="sm" className="mb-2 block font-bold tracking-widest text-muted-foreground/70">
                Dither
            </DawEyebrowLabel>
            <Row align="stretch" wrap gap={1}>
                {(hasPcmControls ? DITHER_OPTIONS : []).map((option) => (
                    <Button
                        key={option.value}
                        variant="ghost"
                        size="sm"
                        className={`h-6 rounded-md px-2 text-[10px] ${
                            draft.dither === option.value
                                ? 'bg-surface-raised text-foreground font-medium shadow-sm'
                                : 'text-muted-foreground hover:bg-surface-panel hover:text-foreground'
                        }`}
                        onClick={() => draft.updateDither(option.value)}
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
    );
};

const Mp3QualityField = ({ draft, exporting }: { draft: ExportDialogDraftModel; exporting: boolean }): ReactElement => (
    <div className="col-span-2 rounded-lg border border-border-hairline bg-surface-well/50 p-3">
        <DawEyebrowLabel size="sm" className="mb-2 block font-bold tracking-widest text-muted-foreground/70">
            MP3 Quality
        </DawEyebrowLabel>
        <Row align="stretch" wrap gap={1}>
            {MP3_BIT_RATES.map((br) => (
                <Button
                    key={br}
                    variant="ghost"
                    size="sm"
                    className={`h-6 rounded-md px-2 text-[10px] ${
                        draft.mp3BitRate === br
                            ? 'bg-surface-raised text-foreground font-medium shadow-sm'
                            : 'text-muted-foreground hover:bg-surface-panel hover:text-foreground'
                    }`}
                    onClick={() => draft.updateMp3BitRate(br)}
                    disabled={exporting}
                >
                    {br}k
                </Button>
            ))}
        </Row>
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
        tone="warm"
        title="Fidelity"
        detail="Choose sample rate, bit depth, and compression quality."
        bodyClassName="grid grid-cols-2 items-start gap-4"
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
