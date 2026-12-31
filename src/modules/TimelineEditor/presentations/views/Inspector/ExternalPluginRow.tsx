import { type ReactElement, useEffect, useId, useRef, useState } from 'react';

import { AutomationMark } from '#/components/daw/AutomationMark';
import { Slider } from '#/components/ui/slider';
import { Switch } from '#/components/ui/switch';
import { type ExternalPluginParameter } from '#/modules/PluginHost/stores';
import {
    editExternalPluginParameter,
    formatExternalPluginParameterValue as askPluginForValueText,
} from '#/modules/PluginHost/useCases';
import { cn } from '#/utils/Styles/cn';

import {
    type ExternalPluginParameterRow,
    formatExternalPluginParameterValue,
    printExternalPluginTypedValue,
    readExternalPluginTypedValue,
    resolveExternalPluginSliderBounds,
    resolveExternalPluginSliderValue,
} from '../../helpers/externalPluginParameterRows';
import { useFollowedAutomationValue } from '../../hooks/useFollowedAutomationValue';

const REFUSED_MESSAGE = 'The plugin refused this change.';
const FOLLOWING_VALUE_TEXT = 'Following automation';
const READ_ONLY_SLIDER_LOOK = { look: 'bar', off: true } as const;
const EDITABLE_SLIDER_LOOK = { look: 'cap' } as const;

type ExternalPluginRowProps = {
    instanceId: string;
    deviceId: string;
    automated: boolean;
    /** The parameter's own store object; a patch to this parameter replaces it. */
    settledParameter: ExternalPluginParameter | undefined;
    row: ExternalPluginParameterRow;
    /** Writes to the list's live region, which is mounted before any edit so the text is announced. */
    onAnnounce: (message: string) => void;
};

type AnsweredValueTextInput = {
    instanceId: string;
    parameterId: number;
    value: number;
    skip: boolean;
};

// The snapshot's text describes the snapshot's value. Any other shown value (a pending edit,
// a followed lane, a value just patched in) asks the plugin, one question in flight at a time:
// the answer for a value no longer shown is dropped by the check below and the next question
// is for the value shown now. Only the latest answer is kept, so a null answer stops a repeat
// question for the value still shown, while a value shown again after another is asked again.
// A followed lane moves every frame, so it never asks; the explicit Number.isFinite check keeps a
// non-finite value from being asked.
const useAnsweredValueText = ({ instanceId, parameterId, value, skip }: AnsweredValueTextInput): string | null => {
    const [answer, setAnswer] = useState<{ value: number; text: string | null } | null>(null);
    const askingRef = useRef(false);
    useEffect(() => {
        if (skip || !Number.isFinite(value) || answer?.value === value || askingRef.current) {
            return;
        }
        askingRef.current = true;
        void (async () => {
            const text = await askPluginForValueText(instanceId, parameterId, value);
            askingRef.current = false;
            setAnswer({ value, text });
        })();
    }, [skip, answer, value, instanceId, parameterId]);
    return answer?.value === value ? answer.text : null;
};

type ParameterEditInput = Pick<ExternalPluginRowProps, 'instanceId' | 'row' | 'onAnnounce'>;

const useParameterEdit = ({ instanceId, row, onAnnounce }: ParameterEditInput) => {
    const [refused, setRefused] = useState(false);
    // The store moves only once the plugin accepts a change, so while the latest send is in flight the
    // row holds the value it asked for; otherwise a second nudge would start from the stale store value.
    const [pendingValue, setPendingValue] = useState<number | null>(null);
    const latestSendRef = useRef(0);

    const sendEdit = async (requested: number, send: number): Promise<void> => {
        try {
            await editExternalPluginParameter({ instanceId, parameterId: row.id, value: requested });
        } catch {
            if (latestSendRef.current === send) {
                setPendingValue(null);
                setRefused(true);
                onAnnounce(`${row.name}: ${REFUSED_MESSAGE}`);
            }
            return;
        }
        if (latestSendRef.current === send) {
            setPendingValue(null);
        }
    };

    const edit = (requested: number): void => {
        const send = ++latestSendRef.current;
        setRefused(false);
        onAnnounce('');
        setPendingValue(requested);
        void sendEdit(requested, send);
    };

    return { refused, pendingValue, edit };
};

const isToggledOn = (row: ExternalPluginParameterRow, value: number): boolean => value - row.min >= 0.5;

/** The value in words where the plugin gives none. */
function describePlainValue(row: ExternalPluginParameterRow, value: number): string {
    if (row.kind !== 'toggle') {
        return formatExternalPluginParameterValue(row, value);
    }
    return isToggledOn(row, value) ? 'On' : 'Off';
}

type ShownValueTextInput = {
    instanceId: string;
    row: ExternalPluginParameterRow;
    value: number;
    following: boolean;
};

const useShownValueText = ({ instanceId, row, value, following }: ShownValueTextInput): string => {
    const snapshotText = value === row.value ? row.displayText : null;
    const answeredText = useAnsweredValueText({
        instanceId,
        parameterId: row.id,
        value,
        skip: snapshotText !== null || following,
    });
    return snapshotText ?? answeredText ?? describePlainValue(row, value);
};

const describeBy = (descriptions: readonly { present: boolean; id: string }[]): string | undefined =>
    descriptions
        .filter((description) => description.present)
        .map((description) => description.id)
        .join(' ') || undefined;

type ParameterNameProps = {
    name: string;
    automated: boolean;
    automatedDescriptionId: string;
    readOnly: boolean;
    readOnlyDescriptionId: string;
};

const ParameterName = ({
    name,
    automated,
    automatedDescriptionId,
    readOnly,
    readOnlyDescriptionId,
}: ParameterNameProps): ReactElement => (
    <span className="flex min-w-0 items-center gap-[5px]">
        <span className="truncate text-xs leading-4 text-text-secondary" title={name}>
            {name}
        </span>
        {automated && (
            <>
                <AutomationMark className="size-[11px] shrink-0 text-(--color-control-fill-patina)" strokeWidth={2} />
                <span id={automatedDescriptionId} className="sr-only">
                    Automated
                </span>
            </>
        )}
        {readOnly && (
            <span id={readOnlyDescriptionId} className="sr-only">
                Read-only
            </span>
        )}
    </span>
);

type ParameterControlProps = {
    row: ExternalPluginParameterRow;
    value: number;
    describedBy: string | undefined;
    valueText: string;
    onEdit: (requested: number) => void;
};

const ParameterSlider = ({ row, value, describedBy, valueText, onEdit }: ParameterControlProps): ReactElement => {
    const bounds = resolveExternalPluginSliderBounds(row);
    const look = row.readOnly ? READ_ONLY_SLIDER_LOOK : EDITABLE_SLIDER_LOOK;

    return (
        <Slider
            {...look}
            aria-label={row.name}
            aria-describedby={describedBy}
            aria-valuetext={valueText}
            disabled={row.readOnly}
            min={bounds.min}
            max={bounds.max}
            step={bounds.step}
            value={[resolveExternalPluginSliderValue(value, bounds)]}
            onValueChange={([requested]) => {
                if (requested !== undefined) {
                    onEdit(requested);
                }
            }}
            typedText={{
                print: printExternalPluginTypedValue,
                read: (text) => readExternalPluginTypedValue(text, row.kind, bounds),
            }}
        />
    );
};

const ParameterControl = (props: ParameterControlProps): ReactElement => {
    const { row, value, describedBy, onEdit } = props;
    if (row.kind !== 'toggle') {
        return <ParameterSlider {...props} />;
    }
    return (
        <Switch
            aria-label={row.name}
            aria-describedby={describedBy}
            disabled={row.readOnly}
            checked={isToggledOn(row, value)}
            onCheckedChange={(checked) => onEdit(checked ? row.max : row.min)}
        />
    );
};

export const ExternalPluginRow = ({
    instanceId,
    deviceId,
    automated,
    settledParameter,
    row,
    onAnnounce,
}: ExternalPluginRowProps): ReactElement => {
    const rowRef = useRef<HTMLLIElement>(null);
    const automatedDescriptionId = useId();
    const readOnlyDescriptionId = useId();
    const followed = useFollowedAutomationValue({
        deviceId,
        parameterId: row.id,
        automated,
        element: rowRef,
        settledToken: settledParameter,
    });
    const { refused, pendingValue, edit } = useParameterEdit({ instanceId, row, onAnnounce });

    const shownValue = pendingValue ?? followed.value;
    const value = shownValue ?? row.value;
    // The visible number moves with the lane; announcing every step would flood a screen reader.
    const followingAnnounced = followed.following && pendingValue === null;
    const valueText = useShownValueText({ instanceId, row, value, following: followingAnnounced });
    const describedBy = describeBy([
        { present: automated, id: automatedDescriptionId },
        { present: row.readOnly, id: readOnlyDescriptionId },
    ]);

    return (
        <li
            ref={rowRef}
            data-testid={`external-parameter-${String(row.id)}`}
            data-automated={automated ? 'true' : undefined}
        >
            <div className="grid h-[27px] grid-cols-[minmax(0,118px)_minmax(0,1fr)_62px] items-center gap-x-2.5 @max-[275px]:h-auto @max-[275px]:grid-cols-[minmax(0,1fr)_minmax(0,auto)]">
                <ParameterName
                    name={row.name}
                    automated={automated}
                    automatedDescriptionId={automatedDescriptionId}
                    readOnly={row.readOnly}
                    readOnlyDescriptionId={readOnlyDescriptionId}
                />
                <div className="flex min-w-0 items-center @max-[275px]:order-last @max-[275px]:col-span-2">
                    <ParameterControl
                        row={row}
                        value={value}
                        describedBy={describedBy}
                        valueText={followingAnnounced ? FOLLOWING_VALUE_TEXT : valueText}
                        onEdit={edit}
                    />
                </div>
                <span
                    className={cn(
                        'truncate text-right text-xs leading-4 tabular-nums',
                        row.readOnly ? 'text-text-tertiary' : 'text-text-primary'
                    )}
                    title={valueText}
                >
                    {valueText}
                </span>
            </div>
            {followingAnnounced && (
                <span className="block text-xs leading-4 text-text-tertiary">{FOLLOWING_VALUE_TEXT}</span>
            )}
            {refused && <span className="block text-xs leading-4 text-destructive">{REFUSED_MESSAGE}</span>}
        </li>
    );
};
