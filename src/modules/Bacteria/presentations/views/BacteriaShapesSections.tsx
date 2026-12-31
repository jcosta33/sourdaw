import { type ReactElement } from 'react';

import { BezierLfoEditor } from '../components/BezierLfoEditor';
import { SpectralBinEditor } from '../components/SpectralBinEditor';
import { StepSequencerEditor } from '../components/StepSequencerEditor';
import { WaveshaperEditor } from '../components/WaveshaperEditor';
import { type BacteriaPanelModel } from '../hooks/useBacteriaPanel';

const DriveCurveEditor = ({ panel }: { panel: BacteriaPanelModel }): ReactElement | null => {
    const { activeBand, patch } = panel.state;
    const band = patch.bands[activeBand];
    if (!band) {
        return null;
    }

    let detail: string | undefined;
    if (patch.bandCount > 1) {
        detail = `Band ${activeBand + 1}`;
    }

    return (
        // A new editor for each band and device, so that a drag in progress can't be released onto another curve.
        <WaveshaperEditor
            key={`${panel.deviceId}:${activeBand}`}
            curve={{
                x1: band.driveCurveX1,
                y1: band.driveCurveY1,
                x2: band.driveCurveX2,
                y2: band.driveCurveY2,
            }}
            drawn={band.driveCurveDrawn}
            detail={detail}
            onCurveChange={panel.drawDriveCurve}
            onReset={panel.resetDriveCurve}
        />
    );
};

// Two by two, sharing the panel's height, where the panel is about 640px wide or more; below that one column of
// fixed heights (a 28px heading over a 176px screen) that the panel scrolls.
export const BacteriaShapesSection = ({ panel }: { panel: BacteriaPanelModel }): ReactElement => (
    <div className="grid grow auto-rows-[204px] grid-cols-1 gap-4 p-2 @[39rem]/bacteria-controls:grid-cols-2 @[39rem]/bacteria-controls:grid-rows-[repeat(2,minmax(124px,1fr))]">
        <DriveCurveEditor panel={panel} />
        <BezierLfoEditor points={[]} onPointsChange={() => {}} gridDivisions={8} />
        <StepSequencerEditor steps={[]} numSteps={panel.state.patch.stepSeqSteps} onStepsChange={() => {}} />
        <SpectralBinEditor binValues={[]} onBinValuesChange={() => {}} />
    </div>
);
