import { type ReactElement, useEffect, useRef } from 'react';

import { bacteriaModTargetModule } from '../../models/BacteriaModulationIds';
import { type BacteriaModAssignment, type BacteriaRoutingMode } from '../../models/BacteriaPatch';
import { BacteriaPickOne } from '../components/BacteriaPickOne';
import { FitRendererWidth } from '../components/FitRendererWidth';
import { SignalPath } from '../components/SignalPath';
import { BAND_COLOUR_CLASS_NAMES, BOX_HEIGHT, laneName, laneOf, narrowBelow } from '../helpers/signalPathLayout';
import { type BacteriaPanelModel } from '../hooks/useBacteriaPanel';

import { BacteriaBandStrip } from './BacteriaBandStrip';
import { BacteriaLevels } from './BacteriaLevels';

/** Past any device window, so the path always takes the width it is given. */
const WIDEST = 1600;

/** What stands right of the path: the strips, the divider and the levels, with the gaps between them. */
const SIDE_WIDTH = 298;
const STRIP_HEIGHT = 36;

/** The narrowest a key holds its lane's name at; Mid/side's names are the longer ones. */
const BAND_KEY_WIDTH = 60;
const MID_SIDE_KEY_WIDTH = 96;
/** The gap between keys, and the line round the whole group. */
const KEY_GAP = 2;
const KEY_GROUP_EDGE = 8;

/** One line wherever the keys fit, else two even rows. */
function bandKeyColumns(routing: BacteriaRoutingMode, count: number, width: number) {
    const minWidth = routing === 'mid-side' ? MID_SIDE_KEY_WIDTH : BAND_KEY_WIDTH;
    const oneLine = count * (minWidth + KEY_GAP) - KEY_GAP + KEY_GROUP_EDGE <= width;
    return { most: oneLine ? count : Math.ceil(count / 2), minWidth };
}

/** The stations something moves; a route with no depth moves nothing. */
const movedModules = (assignments: readonly BacteriaModAssignment[]) =>
    assignments.flatMap(({ targetParam, amount }) => {
        const target = bacteriaModTargetModule(targetParam);
        return target === null || amount === 0 ? [] : [target];
    });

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
            inputLevel={state.inputDb}
            correctedLinear={panel.correctedLinearCrossover}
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
            onCrossoverCommit={panel.commitCrossoverFreq}
            onCrossoverCancel={panel.cancelCrossoverFreq}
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
            <div className="relative ml-4 w-[164px] shrink-0" style={{ height: BOX_HEIGHT }}>
                {shown.map((band, index) => (
                    <div
                        key={BAND_COLOUR_CLASS_NAMES[index]}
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
                columns={bandKeyColumns(patch.globalRouting, patch.bandCount, width)}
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

/**
 * One lasting element around both layouts of the stage. A focused control that is taken out of the page sends no
 * blur, so focus noted here while the page body has it belonged to a control that has gone: the path takes it.
 */
const KeepStageFocus = ({ children }: { children: ReactElement }): ReactElement => {
    const stageRef = useRef<HTMLDivElement>(null);
    const holdsFocusRef = useRef(false);

    useEffect(() => {
        if (!holdsFocusRef.current || document.activeElement !== document.body) {
            return;
        }
        holdsFocusRef.current = false;
        stageRef.current?.querySelector<HTMLElement>('[role="grid"] [tabindex="0"]')?.focus();
    });

    return (
        <div
            ref={stageRef}
            onFocus={() => {
                holdsFocusRef.current = true;
            }}
            onBlur={() => {
                holdsFocusRef.current = false;
            }}
        >
            {children}
        </div>
    );
};

export const BacteriaSignalPath = ({ panel }: { panel: BacteriaPanelModel }): ReactElement => (
    <FitRendererWidth maxWidth={WIDEST}>
        {(width) => (
            <KeepStageFocus>
                {width - SIDE_WIDTH < narrowBelow(panel.state.patch.globalRouting) ? (
                    <NarrowStage panel={panel} width={width} />
                ) : (
                    <WideStage panel={panel} width={width} />
                )}
            </KeepStageFocus>
        )}
    </FitRendererWidth>
);
