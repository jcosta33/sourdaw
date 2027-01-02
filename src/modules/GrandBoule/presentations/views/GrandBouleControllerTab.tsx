import { type ReactElement, useEffect, useRef, useState } from 'react';

import { Button } from '#/components/ui/button';
import { clamp } from '#/utils/Math/clamp';

import { MIDI_CALIBRATION_RANGES } from '../../models/GrandBouleMidiCalibration';
import { GrandBoulePedalScreen } from '../components/GrandBoulePedalScreen';
import { GrandBoulePianoKnob } from '../components/GrandBoulePianoKnob';
import { GrandBouleVelocityScreen } from '../components/GrandBouleVelocityScreen';
import { VELOCITY_HISTOGRAM_BINS, VelocitySampleRing } from '../helpers/grandBouleControllerModel';
import { formatVelocityCurveLabel } from '../helpers/grandBoulePianoControlsModel';
import { damperLiftFraction } from '../helpers/grandBouleStringsModel';

import { type GrandBoulePanelModel } from './useGrandBoulePanel';

type HistogramState = {
    deviceId: string;
    bins: readonly number[];
    count: number;
};

function createEmptyHistogram(deviceId: string): HistogramState {
    return {
        deviceId,
        bins: Array.from({ length: VELOCITY_HISTOGRAM_BINS }, () => 0),
        count: 0,
    };
}

const VelocityFooterGroup = ({ panel }: { panel: GrandBoulePanelModel }): ReactElement => {
    const [turningCurve, setTurningCurve] = useState(false);
    const calibration = panel.midiCalibration;
    const r = MIDI_CALIBRATION_RANGES;

    let curveReadout = formatVelocityCurveLabel(calibration.velocityCurveExponent);
    if (turningCurve) {
        curveReadout = calibration.velocityCurveExponent.toFixed(2);
    }

    return (
        <section className="grand-boule-grp" aria-label="Velocity">
            <h2>Velocity</h2>
            <div className="grand-boule-ctl-ks">
                <GrandBoulePianoKnob
                    big
                    value={calibration.velocityCurveExponent}
                    onChange={(value, isTransient) => {
                        setTurningCurve(isTransient === true);
                        panel.actions.setVelocityCurveExponent(value);
                    }}
                    min={r.velocityCurveExponent.min}
                    max={r.velocityCurveExponent.max}
                    step={r.velocityCurveExponent.step}
                    defaultValue={r.velocityCurveExponent.default}
                    arcOrigin={1}
                    label="Velocity curve"
                    readout={curveReadout}
                    arcColor="var(--gb-felt)"
                />
                <GrandBoulePianoKnob
                    big
                    value={calibration.velocityFloor}
                    onChange={panel.actions.setVelocityFloor}
                    min={r.velocityFloor.min}
                    max={r.velocityFloor.max}
                    step={r.velocityFloor.step}
                    defaultValue={r.velocityFloor.default}
                    label="Floor"
                    readout={`${Math.round(calibration.velocityFloor * 100)}%`}
                    arcColor="var(--gb-felt)"
                />
                <GrandBoulePianoKnob
                    big
                    value={calibration.velocityCeiling}
                    onChange={panel.actions.setVelocityCeiling}
                    min={r.velocityCeiling.min}
                    max={r.velocityCeiling.max}
                    step={r.velocityCeiling.step}
                    defaultValue={r.velocityCeiling.default}
                    arcOrigin={1}
                    label="Ceiling"
                    readout={`${Math.round(calibration.velocityCeiling * 100)}%`}
                    arcColor="var(--gb-felt)"
                />
            </div>
        </section>
    );
};

const LastNoteReading = ({ lastVelocity }: { lastVelocity: number | null }): ReactElement => {
    let numberText = '\u2014';
    let detailText = 'No note yet';
    if (lastVelocity !== null) {
        numberText = String(lastVelocity);
        detailText = `${Math.round((lastVelocity / 127) * 100)}% of range`;
    }

    return (
        <section className="grand-boule-grp grand-boule-ctl-reading" aria-label="Last note">
            <h2>Last note</h2>
            <div className="grand-boule-ctl-num">{numberText}</div>
            <div className="grand-boule-cap mt-6">Sent to the piano</div>
            <div className="grand-boule-val">{detailText}</div>
        </section>
    );
};

const SustainFooterGroup = ({ panel }: { panel: GrandBoulePanelModel }): ReactElement => {
    const calibration = panel.midiCalibration;
    const r = MIDI_CALIBRATION_RANGES;

    return (
        <section className="grand-boule-grp" aria-label="Sustain pedal">
            <h2>Sustain pedal</h2>
            <div className="grand-boule-ctl-ks">
                <GrandBoulePianoKnob
                    big
                    value={calibration.sustainThreshold}
                    onChange={panel.actions.setSustainThreshold}
                    min={r.sustainThreshold.min}
                    max={r.sustainThreshold.max}
                    step={r.sustainThreshold.step}
                    defaultValue={r.sustainThreshold.default}
                    label="Threshold"
                    readout={`${Math.round(calibration.sustainThreshold * 100)}%`}
                    arcColor="var(--gb-brass)"
                />
                <GrandBoulePianoKnob
                    big
                    value={calibration.ccSmoothingMs}
                    onChange={panel.actions.setCcSmoothingMs}
                    min={r.ccSmoothingMs.min}
                    max={r.ccSmoothingMs.max}
                    step={r.ccSmoothingMs.step}
                    defaultValue={r.ccSmoothingMs.default}
                    label="Smoothing"
                    readout={`${Math.round(calibration.ccSmoothingMs)} ms`}
                    arcColor="var(--gb-brass)"
                />
            </div>
        </section>
    );
};

const DampersReading = ({ sustain, sustainThreshold }: { sustain: number; sustainThreshold: number }): ReactElement => {
    const clampedSustain = clamp(sustain, 0, 1);
    const pedalPercent = Math.round(clampedSustain * 100);
    const liftedPercent = Math.round(damperLiftFraction(clampedSustain, sustainThreshold) * 100);

    return (
        <section className="grand-boule-grp grand-boule-ctl-reading" aria-label="Dampers">
            <h2>Dampers</h2>
            <div className="grand-boule-ctl-num">{`${liftedPercent}%`}</div>
            <div className="grand-boule-cap mt-6">Lifted</div>
            <div className="grand-boule-val">{`Pedal at ${pedalPercent}%`}</div>
        </section>
    );
};

export const GrandBouleControllerTab = ({ panel }: { panel: GrandBoulePanelModel }): ReactElement => {
    const ringRef = useRef<VelocitySampleRing>(new VelocitySampleRing());
    const prevDeviceIdRef = useRef(panel.deviceId);
    const lastProcessedSeqRef = useRef<{ deviceId: string; sequence: number } | null>(null);
    const [histogram, setHistogram] = useState<HistogramState>(() => createEmptyHistogram(panel.deviceId));

    useEffect(() => {
        if (prevDeviceIdRef.current !== panel.deviceId) {
            prevDeviceIdRef.current = panel.deviceId;
            ringRef.current.clear();
            lastProcessedSeqRef.current = null;
            setHistogram(createEmptyHistogram(panel.deviceId));
        }

        const event = panel.lastVelocityEvent;
        if (event === null || event.deviceId !== panel.deviceId) {
            return;
        }

        const last = lastProcessedSeqRef.current;
        if (last !== null && last.deviceId === event.deviceId && last.sequence === event.sequence) {
            return;
        }

        ringRef.current.push(event.velocity);
        lastProcessedSeqRef.current = { deviceId: event.deviceId, sequence: event.sequence };
        const snap = ringRef.current.snapshot();
        setHistogram({ deviceId: panel.deviceId, bins: snap.bins, count: snap.count });
    }, [panel.deviceId, panel.lastVelocityEvent]);

    const handleReset = (): void => {
        panel.actions.resetMidiCalibration();
        ringRef.current.clear();
        lastProcessedSeqRef.current = null;
        panel.clearLastVelocity();
        setHistogram(createEmptyHistogram(panel.deviceId));
    };

    let bins: readonly number[] = [];
    let sampleCount = 0;
    if (histogram.deviceId === panel.deviceId) {
        bins = histogram.bins;
        sampleCount = histogram.count;
    }

    return (
        <div className="grand-boule-controller">
            <div className="grand-boule-ctl">
                <GrandBouleVelocityScreen
                    calibration={panel.midiCalibration}
                    bins={bins}
                    sampleCount={sampleCount}
                    lastVelocity={panel.lastVelocity}
                />
                <GrandBoulePedalScreen
                    sustain={panel.pedals.sustain}
                    sustainThreshold={panel.midiCalibration.sustainThreshold}
                />
            </div>
            <div className="grand-boule-controller-hr" />
            <div className="grand-boule-foot">
                <div className="grand-boule-half">
                    <VelocityFooterGroup panel={panel} />
                    <LastNoteReading lastVelocity={panel.lastVelocity} />
                </div>
                <div className="grand-boule-vr" />
                <div className="grand-boule-half">
                    <SustainFooterGroup panel={panel} />
                    <DampersReading
                        sustain={panel.pedals.sustain}
                        sustainThreshold={panel.midiCalibration.sustainThreshold}
                    />
                    <span className="flex-1" />
                    <Button type="button" size="panel" className="self-start" onClick={handleReset}>
                        Reset defaults
                    </Button>
                </div>
            </div>
        </div>
    );
};
