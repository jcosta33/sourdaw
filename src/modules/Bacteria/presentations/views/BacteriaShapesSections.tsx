import { type ReactElement } from 'react';

import { BezierLfoEditor } from '../components/BezierLfoEditor';
import { SpectralBinEditor } from '../components/SpectralBinEditor';
import { StepSequencerEditor } from '../components/StepSequencerEditor';
import { WaveshaperEditor } from '../components/WaveshaperEditor';
import { type BacteriaPanelModel } from '../hooks/useBacteriaPanel';

// Two by two, sharing the panel's height, where the panel is about 640px wide or more; below that one column of
// fixed heights (a 28px heading over a 176px screen) that the panel scrolls.
export const BacteriaShapesSection = ({ panel }: { panel: BacteriaPanelModel }): ReactElement => (
    <div className="grid grow auto-rows-[204px] grid-cols-1 gap-4 p-2 @[39rem]/bacteria-controls:grid-cols-2 @[39rem]/bacteria-controls:grid-rows-[repeat(2,minmax(124px,1fr))]">
        <WaveshaperEditor segments={[]} onSegmentsChange={() => {}} />
        <BezierLfoEditor points={[]} onPointsChange={() => {}} gridDivisions={8} />
        <StepSequencerEditor steps={[]} numSteps={panel.state.patch.stepSeqSteps} onStepsChange={() => {}} />
        <SpectralBinEditor binValues={[]} onBinValuesChange={() => {}} />
    </div>
);
