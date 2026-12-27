/**
 * MicBlendSlider — mic position mixing with Faders.
 *
 * Compact: single knob for Close vs Room blend.
 * Full: per-mic Fader strips with volume, pan, enable toggle.
 *
 * NOTE: `onSendMicParam` is passed from the parent view so this component
 * does NOT import from useCases/ directly (DDD: components/ is private).
 */
import { type ReactElement } from 'react';

import { DawPluginChip } from '#/components/daw/DawPluginChip';
import { DawPluginSectionHeader } from '#/components/daw/DawPluginSectionHeader';
import { DawPluginToggle } from '#/components/daw/DawPluginToggle';
import { Fader } from '#/components/daw/Fader';
import { RotaryKnob } from '#/components/daw/RotaryKnob';
import { Row, Stack } from '#/components/layout';

import { type MicPositionState } from '../../models/LevainPatch';

type MicBlendSliderProps = {
    micPositions: (MicPositionState | null)[];
    showFull?: boolean;
    selectedMicIndex?: number | null;
    onSelectMic?: (index: number) => void;
    /** Forward mic param changes to the audio engine. Provided by the parent view. */
    onSendMicParam: (micIndex: number, param: string, value: number) => void;
    /** Update mic position state. Provided by the parent view. */
    onUpdateMicPosition: (index: number, updates: Partial<MicPositionState>) => void;
};

type MicNameControlProps = {
    name: string;
    selected: boolean;
    /** Makes the name a selectable mic chip; without it the name is a plain label. */
    onSelect?: () => void;
};

const MicNameControl = ({ name, selected, onSelect }: MicNameControlProps): ReactElement =>
    onSelect ? (
        <DawPluginChip
            choice
            active={selected}
            aria-pressed={selected}
            aria-label={`Select ${name} mic`}
            tone="amber"
            size="sm"
            onClick={onSelect}
        >
            {name}
        </DawPluginChip>
    ) : (
        <span className="text-nano text-muted-foreground/60 uppercase tracking-wider leading-tight text-center">
            {name}
        </span>
    );

/** Full mic mixer: one Fader/toggle/pan strip per loaded mic position. */
const FullMicMixer = ({
    micPositions,
    onSendMicParam,
    onUpdateMicPosition,
    selectedMicIndex,
    onSelectMic,
}: Omit<MicBlendSliderProps, 'showFull'>): ReactElement => (
    <Stack gap={3} className="max-w-[400px]">
        <DawPluginSectionHeader title="Mic Positions" titleClassName="text-muted-foreground" />
        <Row align="end" gap={3}>
            {micPositions.map(
                (mic, i) =>
                    mic && (
                        <Stack align="center" gap={1} key={i}>
                            <DawPluginToggle
                                pressed={mic.enabled}
                                tone="amber"
                                size="xs"
                                onClick={() => {
                                    const enabled = !mic.enabled;
                                    onUpdateMicPosition(i, { enabled });
                                    onSendMicParam(i, 'enabled', enabled ? 1.0 : 0.0);
                                }}
                            >
                                {mic.enabled ? 'ON' : 'OFF'}
                            </DawPluginToggle>
                            <Fader
                                value={mic.enabled ? mic.volume : 0}
                                onChange={(volume) => {
                                    onUpdateMicPosition(i, { volume });
                                    onSendMicParam(i, 'volume', volume);
                                }}
                                min={0}
                                max={1}
                                step={0.5 / 76}
                                fineStep={0.1 / 76}
                                valueScale="gain"
                                unityValue={1}
                                defaultValue={64 / 76}
                                height={100}
                                unit="dB"
                                // audit M-083: the visible mic name sits below the whole
                                // column, so it names nothing to assistive tech — the
                                // slider has to carry its own name and unit.
                                aria-label={`${mic.name} level`}
                            />
                            <RotaryKnob
                                aria-label={`${mic.name} pan`}
                                value={mic.pan}
                                onChange={(v) => {
                                    onUpdateMicPosition(i, { pan: v });
                                    onSendMicParam(i, 'pan', v);
                                }}
                                min={-1}
                                max={1}
                                step={0.01}
                                defaultValue={0}
                                bipolar
                                size="sm"
                                tone="amber"
                            />
                            <MicNameControl
                                name={mic.name}
                                selected={selectedMicIndex === i}
                                onSelect={onSelectMic ? () => onSelectMic(i) : undefined}
                            />
                        </Stack>
                    )
            )}
        </Row>
    </Stack>
);

export const MicBlendSlider = ({
    micPositions,
    showFull,
    onSendMicParam,
    onUpdateMicPosition,
    selectedMicIndex,
    onSelectMic,
}: MicBlendSliderProps): ReactElement => {
    if (showFull) {
        return (
            <FullMicMixer
                micPositions={micPositions}
                onSendMicParam={onSendMicParam}
                onUpdateMicPosition={onUpdateMicPosition}
                selectedMicIndex={selectedMicIndex}
                onSelectMic={onSelectMic}
            />
        );
    }

    // Compact: single Close/Room blend knob. Resolve both mics by their
    // `type` field — never by a fixed index — because the loaded bank decides
    // which array position (if any) carries `room`; the Space macro resolves
    // the same way, so the two controls agree instead of fighting over a
    // different room mic.
    const closeIndex = micPositions.findIndex((mic) => mic?.type === 'close');
    const roomIndex = micPositions.findIndex((mic) => mic?.type === 'room');
    if (closeIndex === -1 || roomIndex === -1) {
        // A blend needs both endpoints; the full mixer still controls the
        // available position directly.
        return <></>;
    }
    const closeVol = micPositions[closeIndex]?.volume ?? 0.8;
    const roomVol = micPositions[roomIndex]?.volume ?? 0.3;
    const total = closeVol + roomVol;
    // Guard the zero case explicitly: when both mics are silent there is no
    // meaningful blend, so sit at the neutral midpoint rather than biasing to
    // Room (the old `+0.001` fudge collapsed to full-Room whenever closeVol was 0).
    const blend = total === 0 ? 0.5 : roomVol / total;

    return (
        <Stack gap={1}>
            <DawPluginSectionHeader title="Space" size="xs" titleClassName="text-muted-foreground/50" />
            <Stack align="center">
                <RotaryKnob
                    aria-label="Close and room microphone blend"
                    value={blend}
                    onChange={(v) => {
                        // Symmetric crossfade so the knob round-trips: with
                        // close = 1 - v and room = v, blend = v/((1-v)+v) = v.
                        // The old `1 - v*0.5` close coupling pulled Close down as
                        // Room rose, so reading `blend` back never matched `v`.
                        const newCloseVol = 1.0 - v;
                        const newRoomVol = v;
                        onUpdateMicPosition(closeIndex, { volume: newCloseVol });
                        onSendMicParam(closeIndex, 'volume', newCloseVol);
                        onUpdateMicPosition(roomIndex, { volume: newRoomVol, enabled: newRoomVol > 0.05 });
                        onSendMicParam(roomIndex, 'volume', newRoomVol);
                        onSendMicParam(roomIndex, 'enabled', newRoomVol > 0.05 ? 1.0 : 0.0);
                    }}
                    tone="amber"
                    min={0}
                    max={1}
                    step={0.01}
                    defaultValue={0.3}
                    size="md"
                />
                <Row align="stretch" justify="between" className="w-full px-1">
                    <span className="text-[6px] text-muted-foreground/40">Close</span>
                    <span className="text-[6px] text-muted-foreground/40">Room</span>
                </Row>
            </Stack>
        </Stack>
    );
};
