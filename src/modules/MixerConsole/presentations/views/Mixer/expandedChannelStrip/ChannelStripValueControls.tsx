import { type ReactElement, type ReactNode, useId, useRef } from 'react';

import { type DrivenValueHandle } from '#/components/daw/drivenValueHandle';
import { Fader } from '#/components/daw/Fader';
import { MixerStripValue } from '#/components/daw/MixerStripValue';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Row } from '#/components/layout';
import { FADER_MAX_GAIN, formatGainDb } from '#/utils/audioLevelLaw';
import { cn } from '#/utils/Styles/cn';
import { withMinusSign } from '#/utils/withMinusSign';

import { type Track } from '../../../../models/TrackViewTypes';
import { type ChannelStripActions } from '../../../hooks/useChannelStripActions';
import { type SilentWord } from '../../../hooks/useSilentWord';
import { MixerLevelReadout } from '../MixerLevelReadout';
import { type ChannelStripWidth } from '../MixerStripFrame';

import { AutomatedStripValue } from './AutomatedStripValue';
import { ArmKey, ChannelStripMarks, hasStripMarks, StripArmRow } from './ChannelStripToggles';
import { type ChannelValueMenuController } from './useChannelValueMenu';
import { useKeyStepping } from './useKeyStepping';

type ValueControlProps = {
    track: Track;
    actions: ChannelStripActions;
};

type GainControlProps = ValueControlProps & {
    width: ChannelStripWidth;
    menu: ChannelValueMenuController;
    silent?: SilentWord;
};

type ChannelStripValueControlsProps = ValueControlProps & {
    width: ChannelStripWidth;
    silent?: SilentWord;
    gainMenu: ChannelValueMenuController;
    panMenu: ChannelValueMenuController;
};

function formatPanReadout(pan: number): string {
    const rounded = Math.round(pan);
    if (rounded === 0) {
        return 'C';
    }
    if (rounded > 0) {
        return `R${rounded}`;
    }
    return `L${Math.abs(rounded)}`;
}

type ValueSurroundInput = ValueControlProps & {
    width: ChannelStripWidth;
    setting: boolean;
    level: string;
};

/** The keys and marks that stand around the value, which depend on the strip's width. */
function valueSurround({ track, actions, width, setting, level }: ValueSurroundInput) {
    let keyRow: ReactNode;
    if (width === 'narrow') {
        keyRow = <StripArmRow track={track} actions={actions} setting={setting} level={level} />;
    }
    let besideKey: ReactNode;
    let signPlace: 'open' | 'besideArmedKey' = 'open';
    if (track.armed && width === 'normal') {
        // Disarming removes the key that stands beside the value.
        besideKey = <ArmKey track={track} actions={actions} leavesOnDisarm />;
        signPlace = 'besideArmedKey';
    }
    let marks: ReactNode;
    if (hasStripMarks(track)) {
        marks = <ChannelStripMarks track={track} width={width} />;
    }
    return { keyRow, besideKey, marks, signPlace };
}

function GainControl({ track, actions, width, menu, silent }: GainControlProps): ReactElement {
    const { controlRef, onControlContextMenu, onControlKeyDown, invalidate } = menu;
    const descriptionId = useId();
    const stepping = useKeyStepping();
    const drivenFaderRef = useRef<DrivenValueHandle>(null);
    const level = withMinusSign(formatGainDb(actions.displayGain));
    const setting = actions.isSettingGain || stepping.isStepping;
    const { signPlace, ...surround } = valueSurround({ track, actions, width, setting, level });
    return (
        <MixerLevelReadout
            trackId={track.id}
            silent={silent}
            channelName={track.name}
            narrow={width === 'narrow'}
            wide={width === 'wide'}
            control={
                /*
                 * audit M-083: the fader is keyboard-operable, and a keyboard write
                 * never produces a pointerup. The matching `onKeyUp` keeps a touch-mode
                 * gain change made from the keyboard from leaving the automation lane
                 * latched until transport stop. The wrapper is a delegation container
                 * for events bubbling out of the fader, so it is marked presentational —
                 * the slider inside carries the semantics.
                 */
                <div
                    ref={controlRef}
                    role="presentation"
                    className="flex flex-1 flex-col"
                    data-testid={`channel-gain-${track.id}`}
                    onPointerDown={stepping.onPointerDown}
                    onPointerUp={actions.releaseGainAutomation}
                    onKeyUp={(event) => {
                        if (stepping.onKeyUp(event)) {
                            actions.releaseGainAutomation();
                        }
                    }}
                    onBlur={stepping.onBlur}
                    onContextMenu={onControlContextMenu}
                    onKeyDown={(event) => {
                        // Read first: the menu's own keys are claimed by the line after.
                        stepping.onKeyDown(event);
                        onControlKeyDown(event);
                    }}
                >
                    <Fader
                        // Mid-drag the strip draws the gesture, not project truth: the
                        // transient half of the gesture only reaches the audio engine,
                        // so reading `track.gain` here would leave the cap pinned while
                        // the level moved.
                        value={actions.displayGain}
                        onChange={(value, isTransient) => {
                            invalidate();
                            actions.setGain(value, isTransient);
                        }}
                        min={0}
                        // The fader law's own ceiling — the same bound the writer clamps
                        // to, so this control can never ask for a value `setTrackGain`
                        // would refuse and strand the undo entry's `expectedGain`.
                        max={FADER_MAX_GAIN}
                        valueScale="gain"
                        unityValue={1}
                        step={0.01}
                        fineStep={0.001}
                        defaultValue={1}
                        height="fill"
                        aria-label={`${track.name} gain`}
                        aria-describedby={descriptionId}
                        drivenValueRef={drivenFaderRef}
                    />
                </div>
            }
            value={level}
            wrapValue={(shown, clipped) => (
                <AutomatedStripValue
                    trackId={track.id}
                    automationMode={track.automationMode}
                    parameter="gain"
                    value={shown}
                    baseValue={`${level} dB`}
                    followsPlaying={!clipped && !setting}
                    descriptionId={descriptionId}
                    drivenValueRef={drivenFaderRef}
                    signPlace={signPlace}
                />
            )}
            {...surround}
        />
    );
}

function PanControl({
    track,
    actions,
    width,
    menu,
}: ValueControlProps & { width: ChannelStripWidth; menu: ChannelValueMenuController }): ReactElement {
    const { controlRef, onControlContextMenu, onControlKeyDown, invalidate } = menu;
    const descriptionId = useId();
    const panReadout = formatPanReadout(actions.displayPan);
    const stepping = useKeyStepping();
    const drivenKnobRef = useRef<DrivenValueHandle>(null);
    return (
        <Row justify="center" className={cn('h-[25px] w-full shrink-0', width === 'narrow' ? 'gap-1' : 'gap-1.5')}>
            <div
                ref={controlRef}
                role="presentation"
                className="shrink-0"
                data-testid={`channel-pan-${track.id}`}
                onPointerDown={stepping.onPointerDown}
                onPointerUp={actions.releasePanAutomation}
                onKeyUp={(event) => {
                    if (stepping.onKeyUp(event)) {
                        actions.releasePanAutomation();
                    }
                }}
                onBlur={stepping.onBlur}
                onContextMenu={onControlContextMenu}
                onKeyDown={(event) => {
                    stepping.onKeyDown(event);
                    onControlKeyDown(event);
                }}
            >
                <RotaryKnob
                    value={actions.displayPan}
                    onChange={(value, isTransient) => {
                        invalidate();
                        actions.setPan(value, isTransient);
                    }}
                    min={-50}
                    max={50}
                    defaultValue={0}
                    size="strip"
                    arcColor="var(--mixer-track-mark)"
                    aria-label={`${track.name} pan`}
                    aria-describedby={descriptionId}
                    drivenValueRef={drivenKnobRef}
                    bipolar
                />
            </div>
            {/* A fixed width keeps the knob still while the text under it changes. */}
            <span className="flex w-[22px] justify-center">
                <MixerStripValue>
                    <AutomatedStripValue
                        trackId={track.id}
                        automationMode={track.automationMode}
                        parameter="pan"
                        value={panReadout}
                        baseValue={panReadout}
                        followsPlaying={!actions.isSettingPan && !stepping.isStepping}
                        descriptionId={descriptionId}
                        drivenValueRef={drivenKnobRef}
                        signPlace={width === 'narrow' ? 'besidePanKnob' : 'open'}
                    />
                </MixerStripValue>
            </span>
        </Row>
    );
}

export const ChannelStripValueControls = ({
    track,
    actions,
    width,
    silent,
    gainMenu,
    panMenu,
}: ChannelStripValueControlsProps): ReactElement => (
    <>
        <PanControl track={track} actions={actions} width={width} menu={panMenu} />
        <GainControl track={track} actions={actions} width={width} menu={gainMenu} silent={silent} />
    </>
);
