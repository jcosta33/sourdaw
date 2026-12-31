import { createContext, type KeyboardEvent, type ReactElement, type ReactNode, use } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DeviceKnob } from '#/components/daw/DeviceKnob';
import { RotaryKnob, type RotaryKnobComponent } from '#/components/daw/RotaryKnob';
import { Button } from '#/components/ui/button';

import { LEVAIN_PART_ARC_COLOR } from '../helpers/levainPartColours';
import { levelText, panText, spokenPanText } from '../helpers/levainReadouts';

import { LevainStripGroup } from './LevainStripGroup';

import type { MicPositionState } from '../../models/LevainPatch';

type MicWrites = {
    /** Forward a mic change to the audio engine. */
    onSendMicParam: (micIndex: number, param: string, value: number) => void;
    onUpdateMicPosition: (index: number, updates: Partial<MicPositionState>) => void;
};

type LevainMicGroupProps = MicWrites & {
    deviceId: string;
    /** By the engine's mic index; a null slot holds no loaded mic. */
    positions: readonly (MicPositionState | null)[];
    selectedIndex: number | null;
    loading: boolean;
    onSelectMic: (index: number) => void;
    /** Stands after the shown mic's knobs. */
    children: ReactNode;
};

type ShownMic = { mic: MicPositionState; index: number };

const LEVEL_STEP = 0.5 / 76;
const LEVEL_FINE_STEP = 0.1 / 76;
const LEVEL_PAGE_STEP = LEVEL_STEP * 10;

const MicNameContext = createContext('');

// The knobs print one word, and say which mic they belong to.
const LevelDial: RotaryKnobComponent = (props) => {
    const micName = use(MicNameContext);
    return <RotaryKnob {...props} aria-label={`${micName} level`} />;
};
const PanDial: RotaryKnobComponent = (props) => {
    const micName = use(MicNameContext);
    return <RotaryKnob {...props} aria-label={`${micName} pan`} />;
};

/** One move of a level, snapped to the grid of the step taken and held between silence and unity. */
function steppedLevel(level: number, step: number, direction: 1 | -1): number {
    const snapped = Math.round((level + direction * step) / step) * step;
    return Math.max(0, Math.min(1, Number(snapped.toPrecision(12))));
}

/** The level a key asks for: arrows step it, finely with Shift, and Page keys move it ten steps. */
function keyedLevel(key: string, fine: boolean, level: number): number | null {
    const arrowStep = fine ? LEVEL_FINE_STEP : LEVEL_STEP;
    switch (key) {
        case 'ArrowUp':
        case 'ArrowRight':
            return steppedLevel(level, arrowStep, 1);
        case 'ArrowDown':
        case 'ArrowLeft':
            return steppedLevel(level, arrowStep, -1);
        case 'PageUp':
            return steppedLevel(level, LEVEL_PAGE_STEP, 1);
        case 'PageDown':
            return steppedLevel(level, LEVEL_PAGE_STEP, -1);
        case 'Home':
            return 0;
        case 'End':
            return 1;
        default:
            return null;
    }
}

/** Sets a mic's level or pan in the patch and in the engine. */
function setMicParam(target: ShownMic & MicWrites, param: 'volume' | 'pan', value: number): void {
    target.onUpdateMicPosition(target.index, param === 'volume' ? { volume: value } : { pan: value });
    target.onSendMicParam(target.index, param, value);
}

function MicLevel(props: ShownMic & MicWrites): ReactElement {
    // A switched-off mic shows the level it keeps, so a move starts from that and not from silence.
    const level = props.mic.volume;
    // The level keys are taken before the knob sees them: it snaps to other digits and has no Page keys.
    function handleKeyDown(event: KeyboardEvent): void {
        const next = keyedLevel(event.key, event.shiftKey, level);
        const isDragging = event.target instanceof Element && event.target.hasAttribute('data-dragging');
        if (next === null || isDragging) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        if (next !== level) {
            setMicParam(props, 'volume', next);
        }
    }

    return (
        <div role="presentation" className="flex w-[78px] justify-center" onKeyDownCapture={handleKeyDown}>
            <DeviceKnob
                size="panel"
                name="Level"
                rotaryKnob={LevelDial}
                valueText={levelText(level)}
                value={level}
                onChange={(volume) => setMicParam(props, 'volume', volume)}
                min={0}
                max={1}
                step={LEVEL_STEP}
                fineStep={LEVEL_FINE_STEP}
                defaultValue={64 / 76}
                arcColor={LEVAIN_PART_ARC_COLOR}
                dimmed={!props.mic.enabled}
            />
        </div>
    );
}

function MicPan(props: ShownMic & MicWrites): ReactElement {
    return (
        <div className="flex w-[78px] justify-center">
            <DeviceKnob
                size="panel"
                name="Pan"
                rotaryKnob={PanDial}
                valueText={panText(props.mic.pan)}
                spokenText={spokenPanText(props.mic.pan)}
                value={props.mic.pan}
                onChange={(pan) => setMicParam(props, 'pan', pan)}
                min={-1}
                max={1}
                step={0.01}
                defaultValue={0}
                bipolar
                arcColor={LEVAIN_PART_ARC_COLOR}
            />
        </div>
    );
}

/** The mic's on and off key. */
function MicKey({
    mic,
    index,
    size,
    onSendMicParam,
    onUpdateMicPosition,
}: ShownMic & MicWrites & { size: 'panel' | 'xs' }): ReactElement {
    const isAside = size === 'xs';
    return (
        <Button
            type="button"
            size={size}
            className={isAside ? undefined : 'w-20'}
            aria-pressed={mic.enabled}
            aria-label={isAside ? `${mic.name} mic on` : `${mic.name} mic`}
            onClick={() => {
                const enabled = !mic.enabled;
                onUpdateMicPosition(index, { enabled });
                onSendMicParam(index, 'enabled', enabled ? 1.0 : 0.0);
            }}
        >
            {isAside ? 'On' : mic.name}
        </Button>
    );
}

type MicColumnProps = MicWrites &
    Pick<LevainMicGroupProps, 'positions' | 'loading' | 'onSelectMic'> & { shown: ShownMic | null };

/** Which mic the knobs beside it set, and how many are loaded. */
function MicColumn({ shown, positions, loading, onSelectMic, ...writes }: MicColumnProps): ReactElement {
    // A mic is known by its engine slot: two loaded mics can be of one type.
    const loaded = positions.flatMap((mic, engineIndex) => (mic ? [{ mic, engineIndex }] : []));
    const count = loaded.length;
    let control = (
        <p role="status" className="text-text-tertiary">
            {loading ? 'Loading microphones…' : 'No microphones available.'}
        </p>
    );
    if (shown !== null && count === 1) {
        control = <MicKey {...shown} {...writes} size="panel" />;
    } else if (shown !== null) {
        control = (
            <DawCompactSelect
                size="panel"
                className="w-[88px] pl-[5px] text-caption"
                aria-label="Selected mic"
                value={shown.index}
                onChange={(event) => onSelectMic(Number(event.target.value))}
            >
                {loaded.map(({ mic, engineIndex }) => (
                    <option key={engineIndex} value={engineIndex}>
                        {mic.name}
                    </option>
                ))}
            </DawCompactSelect>
        );
    }

    return (
        <div className="flex w-[88px] flex-col items-start text-[11px] leading-[14px]">
            {control}
            <span className="mt-[21px] text-text-tertiary">Loaded</span>
            <span className="text-text-primary">{`${count} mic${count === 1 ? '' : 's'}`}</span>
        </div>
    );
}

/** The picked mic, or the first loaded one while nothing is picked or the pick holds no loaded mic. */
function shownMic(positions: LevainMicGroupProps['positions'], selectedIndex: number | null): ShownMic | null {
    if (selectedIndex !== null) {
        const picked = positions[selectedIndex];
        if (picked) {
            return { mic: picked, index: selectedIndex };
        }
    }
    const index = positions.findIndex((position) => position !== null);
    const mic = positions[index];
    return mic ? { mic, index } : null;
}

export function LevainMicGroup({
    deviceId,
    positions,
    selectedIndex,
    loading,
    onSelectMic,
    onSendMicParam,
    onUpdateMicPosition,
    children,
}: LevainMicGroupProps): ReactElement {
    const shown = shownMic(positions, selectedIndex);
    const writes = { onSendMicParam, onUpdateMicPosition };
    const hasSeveral = positions.filter((position) => position !== null).length > 1;

    return (
        <LevainStripGroup
            name="Mics"
            aside={shown !== null && hasSeveral ? <MicKey {...shown} {...writes} size="xs" /> : null}
        >
            <MicColumn
                shown={shown}
                positions={positions}
                loading={loading}
                onSelectMic={onSelectMic}
                {...writes}
            />
            {shown === null ? (
                <div className="w-[156px]" />
            ) : (
                <MicNameContext value={shown.mic.name}>
                    {/* Keyed by device and mic, so a drag never carries to another mic. */}
                    <MicLevel key={`level:${deviceId}:${shown.index}`} {...shown} {...writes} />
                    <MicPan key={`pan:${deviceId}:${shown.index}`} {...shown} {...writes} />
                </MicNameContext>
            )}
            {children}
        </LevainStripGroup>
    );
}
