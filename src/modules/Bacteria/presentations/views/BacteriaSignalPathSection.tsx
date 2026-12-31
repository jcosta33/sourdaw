import { type ReactElement } from 'react';

import { bacteriaModTargetModule } from '../../models/BacteriaModulationIds';
import { type BacteriaModAssignment } from '../../models/BacteriaPatch';
import { BacteriaPickOne } from '../components/BacteriaPickOne';
import { FitRendererWidth } from '../components/FitRendererWidth';
import { SignalPath } from '../components/SignalPath';
import { laneName, narrowBelow } from '../helpers/signalPathLayout';
import { type BacteriaPanelModel } from '../hooks/useBacteriaPanel';

/** Past any device window, so the path always takes the width it is given. */
const WIDEST = 1600;

/** The stations something moves; a route with no depth moves nothing. */
const movedModules = (assignments: readonly BacteriaModAssignment[]) =>
    assignments.flatMap(({ targetParam, amount }) => {
        const target = bacteriaModTargetModule(targetParam);
        return target === null || amount === 0 ? [] : [target];
    });

/** Every move of a crossover is saved as it lands, so the end of a gesture has nothing left to do. */
const endCrossoverGesture = (): void => undefined;

export const BacteriaSignalPath = ({ panel }: { panel: BacteriaPanelModel }): ReactElement => {
    const { state } = panel;
    const { patch } = state;

    return (
        <FitRendererWidth maxWidth={WIDEST}>
            {(width) => (
                <div className="flex flex-col gap-2" style={{ width }}>
                    {/* The narrow path shows one band's lane, so the others are chosen here. */}
                    {width < narrowBelow(patch.globalRouting) ? (
                        <BacteriaPickOne
                            name="Band"
                            options={Array.from({ length: patch.bandCount }, (_, index) => ({
                                value: index,
                                label: laneName(patch.globalRouting, index),
                            }))}
                            chosen={state.activeBand}
                            onChoose={panel.setActiveBand}
                        />
                    ) : null}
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
                </div>
            )}
        </FitRendererWidth>
    );
};
