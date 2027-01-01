import { type KeyboardEvent, type ReactElement, useState } from 'react';

import { Check } from 'lucide-react';

import { DawCompactInput } from '#/components/daw/DawCompactInput';
import { DawMenuButton } from '#/components/daw/DawMenuParts';
import { Button } from '#/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '#/components/ui/tooltip';
import { useStore } from '#/infra/store/useStore';
import { executeUserAppAction } from '#/modules/Command/useCases';
import { readBeatAtBarBeat, timeSignatureMapStore, transportStore } from '#/modules/Transport/stores';
import { defaultTransportState, formatBarBeatTick } from '#/modules/Transport/useCases';

import { punchRecordingStore, type PunchRecordingState } from '../../stores/punchRecordingStore';
import { definePunchRegion } from '../../useCases/punchRecording/definePunchRegion';
import { setPostRoll } from '../../useCases/punchRecording/setPostRoll';
import { setPreRoll } from '../../useCases/punchRecording/setPreRoll';
import { togglePunchRecording } from '../../useCases/punchRecording/togglePunchRecording';

const emptyPunchState: PunchRecordingState = {
    captures: [],
    defaultPreRoll: 4,
    defaultPostRoll: 2,
    defaultCrossfade: 0.25,
    enabled: false,
};

const BAR_BEAT_PATTERN = /^\s*(\d+)\.(\d+)(?:\.(\d+))?\s*$/u;

/** The beat a typed `bar.beat` or `bar.beat.tick` names, or `null` for text that names none. */
const readTypedPosition = (text: string): number | null => {
    const match = BAR_BEAT_PATTERN.exec(text);
    if (match === null) {
        return null;
    }
    return readBeatAtBarBeat({ bar: Number(match[1]), beat: Number(match[2]), tick: Number(match[3] ?? 0) });
};

type DraftFieldProps = {
    label: string;
    ariaLabel: string;
    testId: string;
    type: 'text' | 'number';
    title?: string;
    /** The stored value as the field shows it; only text that differs from it is an edit. */
    shown: string;
    onEdit: (text: string) => void;
};

type Draft = {
    text: string;
    /** The shown value the text was typed over. */
    base: string;
};

const DraftField = ({ label, ariaLabel, testId, type, title, shown, onEdit }: DraftFieldProps): ReactElement => {
    const [draft, setDraft] = useState<Draft | null>(null);
    // A draft typed over a value that has since changed would write the old one back.
    const typed = draft?.base === shown ? draft.text : null;
    const pending = typed !== null && typed !== shown;

    const commit = (): void => {
        setDraft(null);
        if (pending) {
            onEdit(typed);
        }
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
        if (event.nativeEvent.isComposing) {
            return;
        }
        if (event.key === 'Enter') {
            commit();
        }
        if (event.key === 'Escape') {
            setDraft(null);
        }
    };

    return (
        <label className="grid min-w-0 flex-1 gap-1">
            <span className="text-[11px] leading-[14px] text-text-tertiary">{label}</span>
            <DawCompactInput
                size="micro"
                type={type}
                min={type === 'number' ? 0 : undefined}
                title={title}
                value={typed ?? shown}
                onChange={(event) => setDraft({ text: event.target.value, base: shown })}
                onBlur={commit}
                onKeyDown={handleKeyDown}
                // The surrounding popover leaves this Escape to the field.
                data-pending-edit={pending ? '' : undefined}
                className="px-1.5 tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none"
                aria-label={ariaLabel}
                data-testid={testId}
            />
        </label>
    );
};

/** An edited roll length in beats; text that is no number writes nothing. */
const writeRollBeats = (text: string, write: (beats: number) => void): void => {
    const beats = Number.parseFloat(text);
    if (Number.isFinite(beats)) {
        write(Math.max(0, beats));
    }
};

const PunchPositionFields = (): ReactElement => {
    const transport = useStore(transportStore, defaultTransportState);
    const meterMap = useStore(timeSignatureMapStore, { changes: [] });

    const showPosition = (beat: number): string =>
        formatBarBeatTick({
            beat,
            changes: meterMap.changes,
            defaultNumerator: transport.timeSignatureNumerator,
            defaultDenominator: transport.timeSignatureDenominator,
        });

    const writePosition = (type: 'setPunchIn' | 'setPunchOut', text: string): void => {
        const beat = readTypedPosition(text);
        if (beat !== null) {
            void executeUserAppAction({ type, payload: { beat } });
        }
    };

    const punchIn = showPosition(transport.punchInBeat);
    const punchOut = showPosition(transport.punchOutBeat);

    // Each title carries the whole value, since a field may clip a position with ticks.
    return (
        <>
            <DraftField
                label="In"
                ariaLabel="Punch-in position in bars and beats"
                testId="punch-in-beat"
                type="text"
                title={punchIn}
                shown={punchIn}
                onEdit={(text) => writePosition('setPunchIn', text)}
            />
            <DraftField
                label="Out"
                ariaLabel="Punch-out position in bars and beats"
                testId="punch-out-beat"
                type="text"
                title={punchOut}
                shown={punchOut}
                onEdit={(text) => writePosition('setPunchOut', text)}
            />
        </>
    );
};

export const PunchRecordingControls = (): ReactElement => {
    const punch = useStore(punchRecordingStore, emptyPunchState);
    const transport = useStore(transportStore, defaultTransportState);

    const activeCapture = punch.captures.find((capture) => capture.recording);

    const onDefineRegion = (): void => {
        if (!activeCapture) {
            return;
        }
        definePunchRegion(activeCapture.id, transport.punchInBeat, transport.punchOutBeat);
    };

    return (
        <div role="group" aria-label="Punch recording controls">
            <DawMenuButton
                aria-pressed={punch.enabled}
                leadingContent={punch.enabled ? <Check className="size-3" aria-hidden="true" /> : null}
                onClick={togglePunchRecording}
            >
                Background Capture
            </DawMenuButton>
            <div className="flex items-end gap-1.5 pt-0.5 pr-2 pb-1.5 pl-[26px]">
                <PunchPositionFields />
                <DraftField
                    label="Pre"
                    ariaLabel="Pre-roll in beats"
                    testId="punch-pre-roll"
                    type="number"
                    title="Pre-roll beats captured before punch-in"
                    shown={String(punch.defaultPreRoll)}
                    onEdit={(text) => writeRollBeats(text, setPreRoll)}
                />
                <DraftField
                    label="Post"
                    ariaLabel="Post-roll in beats"
                    testId="punch-post-roll"
                    type="number"
                    title="Post-roll beats captured after punch-out"
                    shown={String(punch.defaultPostRoll)}
                    onEdit={(text) => writeRollBeats(text, setPostRoll)}
                />
                <Tooltip>
                    <TooltipTrigger asChild>
                        <Button
                            size="bar"
                            aria-label="Mark punch region from current capture"
                            disabled={!activeCapture}
                            onClick={onDefineRegion}
                        >
                            Mark
                        </Button>
                    </TooltipTrigger>
                    <TooltipContent>
                        {activeCapture
                            ? 'Carve a punch region from the active background capture'
                            : 'Start playback with background capture enabled to mark a region'}
                    </TooltipContent>
                </Tooltip>
            </div>
        </div>
    );
};
