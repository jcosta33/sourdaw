import { type ReactElement } from 'react';

import { Row, Stack } from '#/components/layout';
import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';

import { type BacteriaPanelModel } from '../hooks/useBacteriaPanel';

import {
    BODY_CHOICES,
    BChip,
    type BacteriaBand,
    DISTORTION_MODE_LABELS,
    DISTORTION_MODES,
    FILTER_MODE_LABELS,
    FILTER_MODES,
    K,
    SectionHeader,
} from './BacteriaPanelParts';

type BandModuleProps = { panel: BacteriaPanelModel; band: BacteriaBand };

const DistortionModeChips = ({ panel, band }: BandModuleProps): ReactElement => (
    <Row wrap gap={2}>
        <BChip
            active={Boolean(band.distortionEnabled)}
            onClick={() => panel.setBandParam('distortionEnabled', !band.distortionEnabled)}
        >
            Enabled
        </BChip>
        <Row wrap gap={1}>
            {DISTORTION_MODES.map((mode) => (
                <BChip
                    key={mode}
                    choice
                    active={band.distortionMode === mode}
                    onClick={() => panel.setBandParam('distortionMode', mode)}
                >
                    {DISTORTION_MODE_LABELS[mode]}
                </BChip>
            ))}
        </Row>
    </Row>
);

const DistortionKnobs = ({ panel, band }: BandModuleProps): ReactElement => (
    <Row wrap gap={4}>
        <K
            v={band.drive}
            k="drive"
            label="Drive"
            min={0}
            max={100}
            step={1}
            def={25}
            unit="%"
            onBandChange={panel.setBandParam}
        />
        <K
            v={band.asymmetry}
            k="asymmetry"
            label="Asym"
            min={-1}
            max={1}
            step={0.01}
            def={0}
            onBandChange={panel.setBandParam}
        />
        {band.distortionMode === 'foldback' ? (
            <K
                v={band.foldbackThreshold}
                k="foldbackThreshold"
                label="Fold"
                min={0.1}
                max={1}
                step={0.01}
                def={0.7}
                onBandChange={panel.setBandParam}
            />
        ) : null}
        {band.distortionMode === 'bitcrush' ? (
            <>
                <K
                    v={band.bitDepth}
                    k="bitDepth"
                    label="Bits"
                    min={1}
                    max={24}
                    step={1}
                    def={16}
                    onBandChange={panel.setBandParam}
                />
                <K
                    v={band.sampleRateReduce}
                    k="sampleRateReduce"
                    label="Rate div"
                    min={1}
                    max={64}
                    step={1}
                    def={1}
                    onBandChange={panel.setBandParam}
                />
            </>
        ) : null}
        {band.distortionMode === 'tube' ? (
            <K
                v={band.tubeBias}
                k="tubeBias"
                label="Bias"
                min={0}
                max={1}
                step={0.01}
                def={0.5}
                onBandChange={panel.setBandParam}
            />
        ) : null}
    </Row>
);

const DistortionControls = ({ panel, band }: BandModuleProps): ReactElement => (
    <Stack gap={3}>
        <DistortionModeChips panel={panel} band={band} />
        <DistortionKnobs panel={panel} band={band} />
    </Stack>
);

const FilterModeChips = ({ panel, band }: BandModuleProps): ReactElement => (
    <Row wrap gap={2}>
        <BChip
            active={Boolean(band.filterEnabled)}
            onClick={() => panel.setBandParam('filterEnabled', !band.filterEnabled)}
        >
            Enabled
        </BChip>
        <Row wrap gap={1}>
            {FILTER_MODES.map((mode) => (
                <BChip
                    key={mode}
                    choice
                    active={band.filterMode === mode}
                    onClick={() => panel.setBandParam('filterMode', mode)}
                >
                    {FILTER_MODE_LABELS[mode]}
                </BChip>
            ))}
        </Row>
    </Row>
);

const FilterKnobs = ({ panel, band }: BandModuleProps): ReactElement => (
    <Row wrap gap={4}>
        <K
            v={band.filterCutoff}
            k="filterCutoff"
            label="Cutoff"
            min={MIN_AUDIBLE_FREQ_HZ}
            max={MAX_AUDIBLE_FREQ_HZ}
            step={1}
            def={8000}
            unit="Hz"
            onBandChange={panel.setBandParam}
        />
        <K
            v={band.filterResonance}
            k="filterResonance"
            label="Reso"
            min={0}
            max={1}
            step={0.01}
            def={0.3}
            onBandChange={panel.setBandParam}
        />
        <K
            v={band.filterEnvAmount}
            k="filterEnvAmount"
            label="Env"
            min={-1}
            max={1}
            step={0.01}
            def={0}
            onBandChange={panel.setBandParam}
        />
        <K
            v={band.filterEnvAttack}
            k="filterEnvAttack"
            label="Atk"
            min={0.1}
            max={500}
            step={0.1}
            def={5}
            unit="ms"
            onBandChange={panel.setBandParam}
        />
        <K
            v={band.filterEnvRelease}
            k="filterEnvRelease"
            label="Rel"
            min={1}
            max={5000}
            step={1}
            def={200}
            unit="ms"
            onBandChange={panel.setBandParam}
        />
    </Row>
);

const FilterControls = ({ panel, band }: BandModuleProps): ReactElement => (
    <Stack gap={3}>
        <FilterModeChips panel={panel} band={band} />
        <FilterKnobs panel={panel} band={band} />
    </Stack>
);

const ChorusControls = ({ panel, band }: BandModuleProps): ReactElement => (
    <Stack gap={3}>
        <BChip
            active={Boolean(band.chorusEnabled)}
            onClick={() => panel.setBandParam('chorusEnabled', !band.chorusEnabled)}
        >
            Enabled
        </BChip>
        <Row wrap gap={4}>
            <K
                v={band.chorusRate}
                k="chorusRate"
                label="Rate"
                min={0.01}
                max={20}
                step={0.01}
                def={1.5}
                unit="Hz"
                onBandChange={panel.setBandParam}
            />
            <K
                v={band.chorusDepth}
                k="chorusDepth"
                label="Depth"
                min={0}
                max={1}
                step={0.01}
                def={0.4}
                onBandChange={panel.setBandParam}
            />
            <K
                v={band.chorusFeedback}
                k="chorusFeedback"
                label="Feed"
                min={-1}
                max={1}
                step={0.01}
                def={0.2}
                onBandChange={panel.setBandParam}
            />
            <K
                v={band.chorusMix}
                k="chorusMix"
                label="Mix"
                min={0}
                max={1}
                step={0.01}
                def={0.5}
                onBandChange={panel.setBandParam}
            />
        </Row>
    </Stack>
);

const PhaserControls = ({ panel, band }: BandModuleProps): ReactElement => (
    <Stack gap={3}>
        <BChip
            active={Boolean(band.phaserEnabled)}
            onClick={() => panel.setBandParam('phaserEnabled', !band.phaserEnabled)}
        >
            Enabled
        </BChip>
        <Row wrap gap={4}>
            <K
                v={band.phaserRate}
                k="phaserRate"
                label="Rate"
                min={0.01}
                max={10}
                step={0.01}
                def={0.5}
                unit="Hz"
                onBandChange={panel.setBandParam}
            />
            <K
                v={band.phaserDepth}
                k="phaserDepth"
                label="Depth"
                min={0}
                max={1}
                step={0.01}
                def={0.7}
                onBandChange={panel.setBandParam}
            />
            <K
                v={band.phaserFeedback}
                k="phaserFeedback"
                label="Feed"
                min={-1}
                max={1}
                step={0.01}
                def={0.5}
                onBandChange={panel.setBandParam}
            />
            <K
                v={band.phaserMix}
                k="phaserMix"
                label="Mix"
                min={0}
                max={1}
                step={0.01}
                def={0.5}
                onBandChange={panel.setBandParam}
            />
        </Row>
    </Stack>
);

const GranularControls = ({ panel, band }: BandModuleProps): ReactElement => (
    <Stack gap={3}>
        <Row wrap gap={2}>
            <BChip
                active={Boolean(band.granularEnabled)}
                onClick={() => panel.setBandParam('granularEnabled', !band.granularEnabled)}
            >
                Enabled
            </BChip>
            <BChip
                active={Boolean(band.grainFreeze)}
                onClick={() => panel.setBandParam('grainFreeze', !band.grainFreeze)}
            >
                Freeze
            </BChip>
        </Row>
        <Row wrap gap={4}>
            <K
                v={band.grainSize}
                k="grainSize"
                label="Size"
                min={10}
                max={500}
                step={1}
                def={80}
                unit="ms"
                onBandChange={panel.setBandParam}
            />
            <K
                v={band.grainDensity}
                k="grainDensity"
                label="Density"
                min={1}
                max={100}
                step={1}
                def={15}
                onBandChange={panel.setBandParam}
            />
            <K
                v={band.grainPosOffset}
                k="grainPosOffset"
                label="Offset"
                min={0}
                max={2000}
                step={1}
                def={100}
                unit="ms"
                onBandChange={panel.setBandParam}
            />
            <K
                v={band.grainPitch}
                k="grainPitch"
                label="Pitch"
                min={-24}
                max={24}
                step={0.1}
                def={0}
                unit="st"
                onBandChange={panel.setBandParam}
            />
            <K
                v={band.grainMix}
                k="grainMix"
                label="Mix"
                min={0}
                max={1}
                step={0.01}
                def={0.5}
                onBandChange={panel.setBandParam}
            />
        </Row>
    </Stack>
);

const SpectralControls = ({ panel, band }: BandModuleProps): ReactElement => (
    <Stack gap={3}>
        <Row wrap gap={2}>
            <BChip
                active={Boolean(band.spectralEnabled)}
                onClick={() => panel.setBandParam('spectralEnabled', !band.spectralEnabled)}
            >
                Enabled
            </BChip>
            <BChip
                active={Boolean(band.spectralFreeze)}
                onClick={() => panel.setBandParam('spectralFreeze', !band.spectralFreeze)}
            >
                Freeze
            </BChip>
        </Row>
        <Row wrap gap={4}>
            <K
                v={band.spectralBlur}
                k="spectralBlur"
                label="Blur"
                min={0}
                max={1}
                step={0.01}
                def={0.5}
                onBandChange={panel.setBandParam}
            />
            <K
                v={band.spectralMix}
                k="spectralMix"
                label="Mix"
                min={0}
                max={1}
                step={0.01}
                def={0.5}
                onBandChange={panel.setBandParam}
            />
        </Row>
    </Stack>
);

const FreqShiftControls = ({ panel, band }: BandModuleProps): ReactElement => (
    <Stack gap={3}>
        <BChip
            active={Boolean(band.freqShiftEnabled)}
            onClick={() => panel.setBandParam('freqShiftEnabled', !band.freqShiftEnabled)}
        >
            Enabled
        </BChip>
        <Row wrap gap={4}>
            <K
                v={band.freqShiftHz}
                k="freqShiftHz"
                label="Shift"
                min={-1000}
                max={1000}
                step={0.1}
                def={0}
                unit="Hz"
                onBandChange={panel.setBandParam}
            />
            <K
                v={band.freqShiftMix}
                k="freqShiftMix"
                label="Mix"
                min={0}
                max={1}
                step={0.01}
                def={0.5}
                onBandChange={panel.setBandParam}
            />
        </Row>
    </Stack>
);

const LofiControls = ({ panel, band }: BandModuleProps): ReactElement => (
    <Stack gap={3}>
        <BChip active={Boolean(band.lofiEnabled)} onClick={() => panel.setBandParam('lofiEnabled', !band.lofiEnabled)}>
            Enabled
        </BChip>
        <Row wrap gap={4}>
            <K
                v={band.lofiAmount}
                k="lofiAmount"
                label="Amount"
                min={0}
                max={100}
                step={1}
                def={0}
                unit="%"
                onBandChange={panel.setBandParam}
            />
            <K
                v={band.codecArtifact}
                k="codecArtifact"
                label="Codec"
                min={0}
                max={1}
                step={0.01}
                def={0}
                onBandChange={panel.setBandParam}
            />
        </Row>
    </Stack>
);

const ConvolutionControls = ({ panel, band }: BandModuleProps): ReactElement => (
    <Stack gap={3}>
        <Row wrap gap={2}>
            <BChip
                active={Boolean(band.convolutionEnabled)}
                onClick={() => panel.setBandParam('convolutionEnabled', !band.convolutionEnabled)}
            >
                Enabled
            </BChip>
            <Row wrap gap={1} role="group" aria-label="Body">
                {BODY_CHOICES.map((choice) => (
                    <BChip
                        key={choice.id}
                        active={band.convolutionIr === choice.id}
                        onClick={() => panel.chooseBody(choice.id)}
                    >
                        {choice.label}
                    </BChip>
                ))}
            </Row>
        </Row>
        <Row wrap gap={4}>
            <K
                v={band.convolutionMix}
                k="convolutionMix"
                label="Mix"
                min={0}
                max={1}
                step={0.01}
                def={0.3}
                onBandChange={panel.setBandParam}
            />
            <K
                v={band.convolutionSeparation}
                k="convolutionSeparation"
                label="Spread"
                min={0}
                max={1}
                step={0.01}
                def={0.5}
                onBandChange={panel.setBandParam}
            />
        </Row>
    </Stack>
);

const MODULE_CONTROLS: Readonly<Record<string, (props: BandModuleProps) => ReactElement>> = {
    distortion: DistortionControls,
    filter: FilterControls,
    chorus: ChorusControls,
    phaser: PhaserControls,
    granular: GranularControls,
    spectral: SpectralControls,
    freqShift: FreqShiftControls,
    lofi: LofiControls,
    convolution: ConvolutionControls,
};

export const BandModuleControls = ({ panel, band }: BandModuleProps): ReactElement => {
    const { moduleMeta } = panel;
    const Controls = MODULE_CONTROLS[panel.state.activeModule];
    return (
        <Stack gap={3} className="bacteria-window p-3">
            <SectionHeader eyebrow="Controls" title={moduleMeta.label} description={moduleMeta.hint} />
            {Controls ? <Controls panel={panel} band={band} /> : null}
        </Stack>
    );
};
