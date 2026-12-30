/**
 * The Layers tab: the four layer rows, the chosen layer's picture, then its level and pan at the tab's foot.
 */
import { type ReactElement, type ReactNode, type RefCallback, use } from 'react';

import { DeviceKnob } from '#/components/daw/DeviceKnob';
import { type RotaryKnobComponent } from '#/components/daw/RotaryKnob';
import { Button } from '#/components/ui/button';

import { getRenderedLayerCount } from '../../models/FermenterLayerCount';
import { ENGINE_NAMES } from '../../models/FermenterPatch';
import { type LayerAction, useKeepLayerActionFocus } from '../hooks/useKeepLayerActionFocus';

import { claimRepeatedEnter } from './claimRepeatedEnter';
import { formatPercent, speakPercent } from './knobValueText';
import { namedKnob, NamedKnobBaseContext } from './namedKnob';
import { PartGroup } from './PartGroup';
import { ReachKnob } from './ReachKnob';

const LAYER_INDEXES = [0, 1, 2, 3];
const LEVEL_KNOBS = LAYER_INDEXES.map((index) => namedKnob(`Layer ${index + 1} level`));
const PAN_KNOBS = LAYER_INDEXES.map((index) => namedKnob(`Layer ${index + 1} pan`));

/** How far a pan stands from the centre, on the side it stands on. */
function panText(
    pan: number,
    words: { left: string; right: string; centre: string },
    share: (value: number) => string
): string {
    const shown = share(Math.abs(pan));
    if (shown === '0%') {
        return words.centre;
    }
    return `${pan < 0 ? words.left : words.right} ${shown}`;
}

type ActionButtonProps = {
    action: LayerAction;
    /** The layer the button adds or removes. */
    number: number;
    buttonRef: RefCallback<HTMLButtonElement>;
    onClick: () => void;
};

const ActionButton = ({ action, number, buttonRef, onClick }: ActionButtonProps): ReactElement => (
    <Button
        ref={buttonRef}
        type="button"
        size="panel-sm"
        className="self-center"
        onClick={onClick}
        onKeyDown={claimRepeatedEnter}
    >
        {action === 'add' ? 'Add layer' : `Remove layer ${number}`}
    </Button>
);

type LayerRowProps = {
    index: number;
    inUse: boolean;
    chosen: boolean;
    engine: number;
    action: LayerAction | null;
    focus: ReturnType<typeof useKeepLayerActionFocus>;
    onChoose: (layer: number) => void;
    onAction: (action: LayerAction) => void;
};

const LayerRow = ({ index, inUse, chosen, engine, action, focus, onChoose, onAction }: LayerRowProps): ReactElement => {
    const number = index + 1;

    return (
        <div data-layer-row={number} className="flex h-8 min-w-0 gap-1.5">
            {inUse ? (
                <Button
                    ref={chosen ? focus.chosenKeyRef : undefined}
                    type="button"
                    variant="row"
                    grow
                    aria-pressed={chosen}
                    onClick={() => onChoose(index)}
                >
                    <span>Layer {number}</span>
                    {/* The app knows the engine of the chosen layer only. */}
                    {chosen ? <span className="ml-auto">{ENGINE_NAMES[engine] ?? 'Wavetable'}</span> : null}
                </Button>
            ) : (
                <span className="min-w-0 grow self-center px-3.5 text-xs text-text-tertiary forced-colors:text-[GrayText]">
                    Layer {number}
                    <span className="sr-only">, not in use</span>
                </span>
            )}
            {/* Keyed, so that a row whose button changes gets a new one: a reused element would keep the focus
                and hand the pressed key to the other action. */}
            {action === null ? null : (
                <ActionButton
                    key={action}
                    action={action}
                    number={number}
                    buttonRef={focus.actionRef(action)}
                    onClick={() => onAction(action)}
                />
            )}
        </div>
    );
};

/** The one thing a row's button can do to the layer count, if it has a button. */
function rowAction(index: number, layerCount: number): LayerAction | null {
    if (index === layerCount) {
        return 'add';
    }
    if (index === layerCount - 1 && layerCount > 1) {
        return 'remove';
    }
    return null;
}

type MixGroupProps = {
    activeLayer: number;
    layerLevel: number;
    layerPan: number;
    onLevelChange: (v: number) => void;
    onPanChange: (v: number) => void;
};

const MixGroup = ({ activeLayer, layerLevel, layerPan, onLevelChange, onPanChange }: MixGroupProps): ReactElement => {
    const Knob = use(NamedKnobBaseContext);

    return (
        <PartGroup name={`Layer ${activeLayer + 1}`} className="w-[158px]">
            <div className="grid grid-cols-2 justify-items-center">
                <DeviceKnob
                    size="panel-sm"
                    tone="fermenter"
                    rotaryKnob={LEVEL_KNOBS[activeLayer] ?? Knob}
                    paramId="layerLevel"
                    name="Level"
                    valueText={formatPercent(layerLevel)}
                    spokenText={speakPercent(layerLevel)}
                    value={layerLevel}
                    onChange={onLevelChange}
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={1}
                />
                <DeviceKnob
                    size="panel-sm"
                    tone="fermenter"
                    rotaryKnob={PAN_KNOBS[activeLayer] ?? Knob}
                    paramId="layerPan"
                    name="Pan"
                    valueText={panText(layerPan, { left: 'L', right: 'R', centre: 'C' }, formatPercent)}
                    spokenText={panText(layerPan, { left: 'Left', right: 'Right', centre: 'Centre' }, speakPercent)}
                    value={layerPan}
                    onChange={onPanChange}
                    min={-1}
                    max={1}
                    step={0.01}
                    defaultValue={0}
                />
            </div>
        </PartGroup>
    );
};

type LayerStackProps = MixGroupProps & {
    rotaryKnob?: RotaryKnobComponent;
    numLayers: number;
    currentEngine: number;
    onActiveLayerChange: (layer: number) => void;
    onNumLayersChange: (n: number) => void;
    /** The chosen layer's picture, which takes the height between the rows and the knobs. */
    display?: ReactNode;
};

export const LayerStack = ({
    rotaryKnob = ReachKnob,
    numLayers,
    currentEngine,
    onActiveLayerChange,
    onNumLayersChange,
    display,
    ...mix
}: LayerStackProps): ReactElement => {
    const layerCount = getRenderedLayerCount(numLayers);
    const focus = useKeepLayerActionFocus();

    function changeCount(action: LayerAction): void {
        onNumLayersChange(action === 'add' ? layerCount + 1 : layerCount - 1);
    }

    return (
        <NamedKnobBaseContext value={rotaryKnob}>
            <div className="flex min-w-0 flex-1 flex-col gap-3.5">
                <div role="group" aria-label="Layers" className="flex min-w-0 flex-col gap-1.5">
                    {LAYER_INDEXES.map((index) => (
                        <LayerRow
                            key={index}
                            index={index}
                            inUse={index < layerCount}
                            chosen={mix.activeLayer === index}
                            engine={currentEngine}
                            action={rowAction(index, layerCount)}
                            focus={focus}
                            onChoose={onActiveLayerChange}
                            onAction={changeCount}
                        />
                    ))}
                </div>
                {display}
                <MixGroup {...mix} />
            </div>
        </NamedKnobBaseContext>
    );
};
