import { type ReactElement } from 'react';

import { bacteriaModTargetModule } from '../../models/BacteriaModulationIds';
import { type BacteriaModAssignment } from '../../models/BacteriaPatch';
import { BacteriaPickOne } from '../components/BacteriaPickOne';
import { FitRendererWidth } from '../components/FitRendererWidth';
import { SignalPath } from '../components/SignalPath';
import { BOX_HEIGHT, laneName, laneOf, narrowBelow } from '../helpers/signalPathLayout';
import { type BacteriaPanelModel } from '../hooks/useBacteriaPanel';

import { BacteriaBandStrip } from './BacteriaBandStrip';
import { BacteriaLevels } from './BacteriaLevels';

/** Past any device window, so the path always takes the width it is given. */
const WIDEST = 1600;

/** What stands right of the path: the strips, the divider and the levels, with the gaps between them. */
const SIDE_WIDTH = 286;
const STRIP_HEIGHT = 36;

/** The stations something moves; a route with no depth moves nothing. */
const movedModules = (assignments: readonly BacteriaModAssignment[]) =>
    assignments.flatMap(({ targetParam, amount }) => {
        const target = bacteriaModTargetModule(targetParam);
        return target === null || amount === 0 ? [] : [target];
    });

/** Every move of a crossover is saved as it lands, so the end of a gesture has nothing left to do. */
const endCrossoverGesture = (): void => undefined;

type PathProps = { panel: BacteriaPanelModel; width: number };

const Path = ({ panel, width }: PathProps): ReactElement => {
    const { state } = panel;
    const { patch } = state;

    return (
        <SignalPath
            width={width}
            bands={patch.bands}
            bandCount={patch.bandCount}
            routing={patch.globalRouting}
            levels={state.bandLevels}
            crossoverFrequencies={[
                patch.crossoverFreq1,
                patch.crossoverFreq2,
                patch.crossoverFreq3,
                patch.crossoverFreq4,
                patch.crossoverFreq5,
            ]}
            slope={patch.crossoverSlope}
            crossoverType={patch.crossoverMode}
            bypassed={Boolean(patch.bypass)}
            chosenBand={state.activeBand}
            chosenModule={panel.moduleMeta.id}
            movedModules={movedModules(patch.modAssignments)}
            onChooseBand={panel.setActiveBand}
            onChooseStation={(band, module) => {
                panel.setActiveBand(band);
                panel.setActiveModule(module);
            }}
            onCrossoverChange={panel.setCrossoverFreq}
            onCrossoverGestureEnd={endCrossoverGesture}
        />
    );
};

/** The path with each band's strip level with its lane, and the levels of the whole signal at the right. */
const WideStage = ({ panel, width }: PathProps): ReactElement => {
    const { patch } = panel.state;
    const shown = patch.bands.slice(0, patch.bandCount);

    return (
        <div className="flex" style={{ width }}>
            <Path panel={panel} width={width - SIDE_WIDTH} />
            <div className="relative ml-4 w-[152px] shrink-0" style={{ height: BOX_HEIGHT }}>
                {shown.map((band, index) => (
                    <div
                        key={`${panel.deviceId}:${index}`}
                        className="absolute left-0"
                        style={{ top: laneOf(shown.length, index).middle - STRIP_HEIGHT / 2 }}
                    >
                        <BacteriaBandStrip panel={panel} bandIndex={index} band={band} />
                    </div>
                ))}
            </div>
            <span aria-hidden="true" className="daw-groove-y mx-[18px] w-0.5 shrink-0" />
            <div className="flex w-20 shrink-0 flex-col items-center justify-between">
                <BacteriaLevels panel={panel} />
            </div>
        </div>
    );
};

/** The path, the chosen band's strip and the levels below one another. */
const NarrowStage = ({ panel, width }: PathProps): ReactElement => {
    const { patch, activeBand } = panel.state;
    const chosen = activeBand < patch.bandCount ? activeBand : 0;
    const band = patch.bands[chosen];

    return (
        <div className="flex flex-col gap-3" style={{ width }}>
            {/* The narrow path shows one band's lane, so the others are chosen here. */}
            <BacteriaPickOne
                name="Band"
                options={Array.from({ length: patch.bandCount }, (_, index) => ({
                    value: index,
                    label: laneName(patch.globalRouting, index),
                }))}
                chosen={chosen}
                onChoose={panel.setActiveBand}
            />
            <Path panel={panel} width={width} />
            {/* The strip at the left and the levels at the right end; a line of its own starts at the left. */}
            <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-3">
                {band ? <BacteriaBandStrip panel={panel} bandIndex={chosen} band={band} /> : null}
                <div className="flex flex-wrap gap-x-8 gap-y-3">
                    <BacteriaLevels panel={panel} />
                </div>
            </div>
        </div>
    );
};

export const BacteriaSignalPath = ({ panel }: { panel: BacteriaPanelModel }): ReactElement => (
    <FitRendererWidth maxWidth={WIDEST}>
        {(width) =>
            width - SIDE_WIDTH < narrowBelow(panel.state.patch.globalRouting) ? (
                <NarrowStage panel={panel} width={width} />
            ) : (
                <WideStage panel={panel} width={width} />
            )
        }
    </FitRendererWidth>
);
