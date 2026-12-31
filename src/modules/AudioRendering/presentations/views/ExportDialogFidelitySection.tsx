import { type ReactElement, useId } from 'react';

import { type ExportDither, type Mp3BitRate, EXPORT_SAMPLE_RATES } from '../../models/ExportSettings';
import { AUDIO_EXPORT_LABELS } from '../../useCases/audioExportLabels';

import { ExportSegments, ExportSettingRow } from './ExportDialogSettingRow';
import { DITHER_OPTIONS, MP3_BIT_RATES, getExportBitDepthLabel } from './exportDialogText';
import { ExportCeilingField, ExportLoudnessChoice, ExportTargetLoudnessField } from './ExportFidelityLoudness';
import { type ExportBitDepth, resolveExportBitDepths } from './resolveExportBitDepths';
import { type ExportDialogDraftModel } from './useExportDialogDraft';

const OPUS_RATE_HELP =
    'Opus is always 48 kHz, prepared directly from the rendered source. Other formats use the selected rate.';

const DITHER_HELP: Partial<Record<ExportDither, string>> = {
    seeded: 'Repeatable re-exports the same project to identical bytes.',
    none: 'Off skips dither entirely for a bit-exact bounce.',
};

type SettingProps = {
    draft: ExportDialogDraftModel;
    exporting: boolean;
};

const hasPcmControls = (draft: ExportDialogDraftModel): boolean =>
    draft.formats.has('wav') || draft.formats.has('flac') || draft.formats.has('mp3');

const UnavailableReason = ({ children }: { children: string }): ReactElement => (
    <p className="text-caption leading-[15px] text-text-tertiary">{children}</p>
);

const SampleRateSetting = ({ draft, exporting }: SettingProps): ReactElement => {
    const opusHelpId = useId();
    const opus = draft.formats.has('opus');
    return (
        <ExportSettingRow column="left" name="Sample rate">
            {draft.activeDraft.settings.sampleRate === 'source' ? (
                <p className="text-caption leading-[15px] text-text-tertiary">
                    {draft.sampleRate
                        ? `Source rate (${(draft.sampleRate / 1000).toFixed(1)}k)`
                        : 'Source rate unavailable — choose an output rate'}
                </p>
            ) : null}
            <ExportSegments<number>
                name="Sample Rate"
                value={draft.sampleRate}
                segments={EXPORT_SAMPLE_RATES.map((rate) => ({ value: rate, label: `${(rate / 1000).toFixed(1)}k` }))}
                disabled={exporting}
                fill
                title={opus ? OPUS_RATE_HELP : undefined}
                describedBy={opus ? opusHelpId : undefined}
                onChoose={draft.updateSampleRate}
            />
            {opus ? (
                <span id={opusHelpId} className="sr-only">
                    {OPUS_RATE_HELP}
                </span>
            ) : null}
        </ExportSettingRow>
    );
};

const BitDepthSetting = ({ draft, exporting }: SettingProps): ReactElement => {
    const { availableBitDepths, bitDepth } = resolveExportBitDepths({
        formats: draft.formats,
        selectedBitDepth: draft.bitDepth,
    });
    const label = getExportBitDepthLabel(draft.formats);
    return (
        <ExportSettingRow column="left" name={label === 'Bit Depth' ? 'Bit depth' : label}>
            {hasPcmControls(draft) ? (
                <ExportSegments<ExportBitDepth>
                    name={label}
                    value={bitDepth}
                    segments={availableBitDepths.map((depth) => ({ value: depth, label: `${depth}-bit` }))}
                    disabled={exporting}
                    fill
                    onChoose={draft.updateBitDepth}
                />
            ) : (
                <UnavailableReason>Vorbis and Opus do not encode a PCM bit depth or dither.</UnavailableReason>
            )}
        </ExportSettingRow>
    );
};

const DitherSetting = ({ draft, exporting }: SettingProps): ReactElement => (
    <ExportSettingRow column="left" name="Dither">
        {hasPcmControls(draft) ? (
            <ExportSegments<ExportDither>
                name="Dither"
                value={draft.dither}
                segments={DITHER_OPTIONS.map((option) => ({ ...option, help: DITHER_HELP[option.value] }))}
                disabled={exporting}
                fill={false}
                onChoose={draft.updateDither}
            />
        ) : (
            <UnavailableReason>Dither applies to PCM formats; Vorbis and Opus use float input.</UnavailableReason>
        )}
    </ExportSettingRow>
);

const Mp3QualitySetting = ({ draft, exporting }: SettingProps): ReactElement => (
    <ExportSettingRow column="left" name="MP3 quality">
        <ExportSegments<Mp3BitRate>
            name="MP3 Quality"
            value={draft.mp3BitRate}
            segments={MP3_BIT_RATES.map((rate) => ({ value: rate, label: `${rate}k` }))}
            disabled={exporting}
            fill
            onChoose={draft.updateMp3BitRate}
        />
    </ExportSettingRow>
);

const CHANNEL_HELP = { 1: 'Mono (1 channel)', 2: 'Stereo (2 channels)' } as const;

const ChannelsSetting = ({ draft, exporting }: SettingProps): ReactElement => (
    <ExportSettingRow column="right" name="Channels">
        <ExportSegments<number>
            name={AUDIO_EXPORT_LABELS.outputChannels}
            value={draft.channels}
            segments={[
                { value: 1, label: 'Mono', help: CHANNEL_HELP[1] },
                { value: 2, label: AUDIO_EXPORT_LABELS.stereo, help: CHANNEL_HELP[2] },
            ]}
            disabled={exporting}
            fill
            onChoose={(channels) => draft.updateChannels(String(channels))}
        />
    </ExportSettingRow>
);

/** Two columns of named settings, listed row by row so that Tab follows what is on screen. */
export const FidelitySettings = ({ draft, exporting }: SettingProps): ReactElement => (
    <div className="grid grid-cols-1 items-center gap-x-7 gap-y-2.5 @min-[560px]:grid-cols-2">
        <SampleRateSetting draft={draft} exporting={exporting} />
        <ChannelsSetting draft={draft} exporting={exporting} />
        <BitDepthSetting draft={draft} exporting={exporting} />
        <ExportLoudnessChoice draft={draft} exporting={exporting} />
        <DitherSetting draft={draft} exporting={exporting} />
        {draft.normalization === 'r128' ? <ExportTargetLoudnessField draft={draft} exporting={exporting} /> : null}
        {draft.formats.has('mp3') ? <Mp3QualitySetting draft={draft} exporting={exporting} /> : null}
        {draft.normalization === 'r128' ? <ExportCeilingField draft={draft} exporting={exporting} /> : null}
    </div>
);
