/**
 * Time-domain warp and audio-rate modulation.
 */
import { type ComponentProps, type ReactElement } from 'react';

import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { DeviceControlReason } from '#/components/daw/DeviceControlReason';
import { DeviceKnob } from '#/components/daw/DeviceKnob';
import { RotaryKnob, type RotaryKnobComponent } from '#/components/daw/RotaryKnob';
import { Button } from '#/components/ui/button';

import { AUDIO_MOD_TARGET_NAMES, WARP_MODE_NAMES } from '../../models/FermenterPatch';

type WarpSectionProps = {
    warpMode: number;
    warpAmount: number;
    audioModRate: number;
    audioModDepth: number;
    audioModTarget: number;
    onParam: (key: string, value: number) => void;
};

const WARP_OFF_REASON = 'No effect while Warp is off.';
const NO_TARGET_REASON = 'No effect while no target is chosen.';
const NO_DEPTH_REASON = 'No effect while Depth is 0%.';
const NO_RATE_REASON = 'No effect while Rate is 0 Hz.';

/** The engine modulates only above this depth (`has_audio_mod` in `voice.rs`). */
const DEPTH_WITHOUT_EFFECT = 0.001;

/** Why Rate and Depth have no effect, each null while it has one. */
function audioModReasons(target: number, rate: number, depth: number): { rate: string | null; depth: string | null } {
    if (target === 0) {
        return { rate: NO_TARGET_REASON, depth: NO_TARGET_REASON };
    }
    return {
        rate: depth <= DEPTH_WITHOUT_EFFECT ? NO_DEPTH_REASON : null,
        // At a rate of 0 the modulator of a new note never leaves zero.
        depth: rate <= 0 ? NO_RATE_REASON : null,
    };
}

/** The printed names, where they are shorter than the accessible ones. */
const SHORT_TARGET_NAMES: Partial<Record<string, string>> = { 'Pitch (FM)': 'Pitch', 'Amp (AM)': 'Amp' };

// The printed name is short, and the accessible name says which part of the sound it belongs to.
const WarpAmountKnob: RotaryKnobComponent = (props) => <RotaryKnob {...props} aria-label="Warp amount" />;
const RateKnob: RotaryKnobComponent = (props) => <RotaryKnob {...props} aria-label="Audio-rate modulation rate" />;
const DepthKnob: RotaryKnobComponent = (props) => <RotaryKnob {...props} aria-label="Audio-rate modulation depth" />;

const formatAudioModRate = (rate: number): string => {
    if (rate < 20) {
        return `${rate.toFixed(1)} Hz`;
    }
    if (rate < 1000) {
        return `${Math.round(rate)} Hz`;
    }
    return `${(rate / 1000).toFixed(1)} kHz`;
};

const formatPercent = (value: number): string => `${Math.round(value * 100)}%`;

// What a knob says where its print rounds a step away: a fine step, or any step of a rate printed in kHz.
const speakAudioModRate = (rate: number): string =>
    rate < 20 ? formatAudioModRate(rate) : `${Number(rate.toFixed(1))} Hz`;
const speakPercent = (value: number): string => `${Number((value * 100).toFixed(1))}%`;

type WarpKnobProps = Omit<ComponentProps<typeof DeviceKnob>, 'size' | 'tone' | 'dimmed' | 'aria-describedby'> & {
    /** Why the knob has no effect now, or null while it has one. */
    reason: string | null;
};

/** A knob that dims and says why while it has no effect, and can still be set. */
const WarpKnob = ({ reason, ...knobProps }: WarpKnobProps): ReactElement => (
    <DeviceControlReason reason={reason}>
        {(reasonId) => (
            <DeviceKnob
                {...knobProps}
                dimmed={reason !== null}
                aria-describedby={reasonId}
                size="panel-sm"
                tone="fermenter"
            />
        )}
    </DeviceControlReason>
);

const PartName = ({ children }: { children: string }): ReactElement => (
    <h3 className="text-xs font-medium leading-4 text-text-primary">{children}</h3>
);

type WarpControlsProps = Pick<WarpSectionProps, 'warpMode' | 'warpAmount' | 'onParam'>;

const WarpControls = ({ warpMode, warpAmount, onParam }: WarpControlsProps): ReactElement => {
    const reason = warpMode === 0 ? WARP_OFF_REASON : null;

    return (
        <div className="flex min-w-0 flex-col gap-[11px] @min-[44rem]/inspector:flex-1">
            <PartName>Warp</PartName>
            <div className="flex items-center gap-3.5">
                <div className="flex w-[76px] shrink-0 justify-center">
                    <WarpKnob
                        reason={reason}
                        rotaryKnob={WarpAmountKnob}
                        name="Amount"
                        valueText={formatPercent(warpAmount)}
                        spokenText={speakPercent(warpAmount)}
                        value={warpAmount}
                        onChange={(value) => onParam('warpAmount', value)}
                        min={0}
                        max={1}
                        step={0.01}
                        defaultValue={0}
                    />
                </div>
                <div className="min-w-0 flex-1">
                    <DawKeySlot size="panel" columns={{ most: 4, minWidth: 72 }} role="group" aria-label="Warp mode">
                        {WARP_MODE_NAMES.map((name, index) => (
                            <Button
                                key={name}
                                type="button"
                                variant="segment"
                                size="panel-segment"
                                aria-pressed={warpMode === index}
                                onClick={() => onParam('warpMode', index)}
                            >
                                {name}
                            </Button>
                        ))}
                    </DawKeySlot>
                </div>
            </div>
        </div>
    );
};

type AudioModControlsProps = Pick<WarpSectionProps, 'audioModRate' | 'audioModDepth' | 'audioModTarget' | 'onParam'>;

const AudioModControls = ({
    audioModRate,
    audioModDepth,
    audioModTarget,
    onParam,
}: AudioModControlsProps): ReactElement => {
    const reasons = audioModReasons(audioModTarget, audioModRate, audioModDepth);

    return (
        <div className="flex min-w-0 flex-col gap-[11px]">
            <PartName>Audio-rate modulation</PartName>
            <div className="flex flex-wrap items-center gap-2">
                <div className="w-[134px] shrink-0">
                    <DawKeySlot
                        size="panel"
                        columns={{ most: 2, minWidth: 60 }}
                        role="group"
                        aria-label="Audio-rate target"
                    >
                        {AUDIO_MOD_TARGET_NAMES.map((name, index) => (
                            <Button
                                key={name}
                                type="button"
                                variant="segment"
                                size="panel-segment"
                                aria-label={name}
                                aria-pressed={audioModTarget === index}
                                onClick={() => onParam('audioModTarget', index)}
                            >
                                {SHORT_TARGET_NAMES[name] ?? name}
                            </Button>
                        ))}
                    </DawKeySlot>
                </div>
                {/* One flex item, so that a narrow window never leaves one knob alone on a line. */}
                <div className="flex gap-2">
                    <div className="flex w-[58px] justify-center">
                        <WarpKnob
                            reason={reasons.rate}
                            rotaryKnob={RateKnob}
                            name="Rate"
                            valueText={formatAudioModRate(audioModRate)}
                            spokenText={speakAudioModRate(audioModRate)}
                            value={audioModRate}
                            onChange={(value) => onParam('audioModRate', value)}
                            min={0}
                            max={5000}
                            step={1}
                            defaultValue={0}
                        />
                    </div>
                    <div className="flex w-[58px] justify-center">
                        <WarpKnob
                            reason={reasons.depth}
                            rotaryKnob={DepthKnob}
                            name="Depth"
                            valueText={formatPercent(audioModDepth)}
                            spokenText={speakPercent(audioModDepth)}
                            value={audioModDepth}
                            onChange={(value) => onParam('audioModDepth', value)}
                            min={0}
                            max={1}
                            step={0.01}
                            defaultValue={0}
                        />
                    </div>
                </div>
            </div>
        </div>
    );
};

export const WarpSection = ({
    warpMode,
    warpAmount,
    audioModRate,
    audioModDepth,
    audioModTarget,
    onParam,
}: WarpSectionProps): ReactElement => (
    <div className="flex min-w-0 flex-col gap-3.5 @min-[44rem]/inspector:flex-row @min-[44rem]/inspector:gap-[18px]">
        <WarpControls warpMode={warpMode} warpAmount={warpAmount} onParam={onParam} />
        <div
            aria-hidden="true"
            className="daw-groove-x h-0.5 shrink-0 @min-[44rem]/inspector:daw-groove-y @min-[44rem]/inspector:h-auto @min-[44rem]/inspector:w-0.5"
        />
        <AudioModControls
            audioModRate={audioModRate}
            audioModDepth={audioModDepth}
            audioModTarget={audioModTarget}
            onParam={onParam}
        />
    </div>
);
