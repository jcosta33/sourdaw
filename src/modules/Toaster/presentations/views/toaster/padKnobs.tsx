import { type ReactElement } from 'react';

import { padColorStyle } from '#/components/daw/padColorStyle';
import { Grid } from '#/components/layout';
import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';

import { type PadState } from '../../../models/ToasterKit';
import { setToasterPadParam } from '../../../useCases/toasterParamBridge/setToasterPadParam';

import { type PadCapabilities } from './panelControls';
import { PanelKnob } from './panelKnob';

// The closed FM hat caps the DSP decay at 60 ms (hihat.rs).
const CLOSED_FM_HIT_MAX = (0.06 - 0.01) / 0.79;

type PadKnobsProps = {
    deviceId: string;
    selectedPadIndex: number;
    selectedPad: PadState;
    capabilities: PadCapabilities;
};

function formatBrightness(cutoff: number): string {
    return cutoff >= 1000 ? `${(cutoff / 1000).toFixed(1)}k` : cutoff.toFixed(0);
}

/** A pad stores its pan from -1 to 1; it reads as the main mixer writes one. */
function formatPan(pan: number): string {
    const percent = Math.round(pan * 100);
    if (percent === 0) {
        return 'C';
    }
    return percent > 0 ? `R${percent}` : `L${-percent}`;
}

function HitKnob({ deviceId, selectedPadIndex, selectedPad, capabilities }: PadKnobsProps): ReactElement {
    const hitMax = capabilities?.closedFmHit ? CLOSED_FM_HIT_MAX : 1;
    let hitValue = selectedPad.decay;
    if (capabilities?.closedFmHit) {
        hitValue = Math.max(0, Math.min(1, selectedPad.decay / hitMax));
    }
    return (
        <PanelKnob
            name="Hit"
            value={hitValue}
            valueText={`${Math.round(hitValue * 100)}%`}
            onChange={(value) => setToasterPadParam(deviceId, selectedPadIndex, 'decay', value * hitMax)}
            gestureOwner={`${deviceId}:${selectedPadIndex}:${hitMax}`}
            unavailable={!capabilities?.hit}
            min={0}
            max={1}
            step={0.01}
            defaultValue={capabilities?.closedFmHit ? 1 : 0.5}
        />
    );
}

const PadKnobs = (props: PadKnobsProps): ReactElement => {
    const { deviceId, selectedPadIndex, selectedPad, capabilities } = props;
    return (
        <Grid cols={6}>
            <HitKnob {...props} />
            <PanelKnob
                name="Tone"
                value={selectedPad.tone}
                valueText={`${Math.round(selectedPad.tone * 100)}%`}
                onChange={(value) => setToasterPadParam(deviceId, selectedPadIndex, 'tone', value)}
                unavailable={!capabilities?.tone}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.5}
            />
            <PanelKnob
                name="Crunch"
                value={selectedPad.drive}
                valueText={selectedPad.drive.toFixed(1)}
                onChange={(value) => setToasterPadParam(deviceId, selectedPadIndex, 'drive', value)}
                unavailable={!capabilities?.crunch}
                min={0}
                max={10}
                step={0.1}
                defaultValue={0}
            />
            <PanelKnob
                name="Level"
                value={selectedPad.volume}
                valueText={`${Math.round(selectedPad.volume * 100)}%`}
                onChange={(value) => setToasterPadParam(deviceId, selectedPadIndex, 'volume', value)}
                min={0}
                max={1}
                step={0.01}
                defaultValue={0.8}
            />
            <PanelKnob
                name="Pan"
                value={selectedPad.pan}
                valueText={formatPan(selectedPad.pan)}
                onChange={(value) => setToasterPadParam(deviceId, selectedPadIndex, 'pan', value)}
                bipolar
                min={-1}
                max={1}
                step={0.01}
                defaultValue={0}
            />
            <PanelKnob
                name="Bright"
                value={selectedPad.filterCutoff}
                valueText={formatBrightness(selectedPad.filterCutoff)}
                onChange={(value) => setToasterPadParam(deviceId, selectedPadIndex, 'filterCutoff', value)}
                min={MIN_AUDIBLE_FREQ_HZ}
                max={MAX_AUDIBLE_FREQ_HZ}
                step={10}
                defaultValue={MAX_AUDIBLE_FREQ_HZ}
            />
        </Grid>
    );
};

export const SelectedPadGroup = (props: PadKnobsProps): ReactElement => (
    <section aria-label="Selected pad" className="flex w-full max-w-[396px] min-w-0 shrink-0 flex-col gap-3">
        <h2
            className="pad-tint truncate text-xs leading-4 font-[450] text-(--pad-line)"
            style={padColorStyle(props.selectedPad.color)}
            title={props.selectedPad.name}
        >
            {props.selectedPad.name}
        </h2>
        <PadKnobs {...props} />
    </section>
);
