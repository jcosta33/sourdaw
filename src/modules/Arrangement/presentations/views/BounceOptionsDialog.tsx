import { type ReactElement, type ReactNode, useId, useState } from 'react';

import { XIcon } from 'lucide-react';
import { RadioGroup } from 'radix-ui';

import { DawCompactCheckbox } from '#/components/daw/DawCompactCheckbox';
import { DawKeySlot } from '#/components/daw/DawKeySlot';
import { Row } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '#/components/ui/dialog';

import { type BounceOptions } from '../../useCases/freezeBounce/bounceTrack';

type BounceTrack = {
    name: string;
};

type BounceOptionsDialogProps = {
    track: BounceTrack;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onConfirm: (options: BounceOptions) => void;
};

type Choice<TValue extends string> = {
    value: TValue;
    label: string;
};

const DESTINATION_CHOICES: Choice<BounceOptions['destination']>[] = [
    { value: 'new-track', label: 'New Track' },
    { value: 'replace', label: 'Replace' },
];

const DESTINATION_CAPTIONS: Record<BounceOptions['destination'], string> = {
    'new-track': 'Create a fresh audio track',
    replace: 'In-place replacement',
};

const NORMALIZATION_CHOICES: Choice<BounceOptions['normalization']>[] = [
    { value: 'off', label: 'Off' },
    { value: 'protection', label: 'Peak Protection' },
    { value: 'full', label: 'Full Normalize' },
];

const TAIL_HANDLING_CHOICES: Choice<BounceOptions['tailHandling']>[] = [
    { value: 'auto', label: 'Auto (Detect)' },
    { value: 'manual', label: 'Fixed (5s)' },
    { value: 'off', label: 'None (Strict)' },
];

const SIGNAL_CHAIN_CHOICES = [
    { key: 'includeInserts', label: 'Include Inserts', caption: 'Bake all plugins into the audio' },
    { key: 'includeSends', label: 'Include Sends', caption: 'Capture return effects' },
    { key: 'includeAutomation', label: 'Include Automation', caption: 'Commit volume and pan movements' },
] as const;

const NamedRow = ({ name, children }: { name: string; children: ReactNode }): ReactElement => (
    <div className="grid grid-cols-[112px_1fr]">
        <span className="text-xs leading-7 text-text-secondary">{name}</span>
        <div className="min-w-0">{children}</div>
    </div>
);

type SegmentedChoiceProps<TValue extends string> = {
    label: string;
    choices: Choice<TValue>[];
    value: TValue;
    onChange: (value: TValue) => void;
    /** Give every key the same width instead of one that follows its text. */
    equalKeys?: boolean;
    describedBy?: string;
};

function SegmentedChoice<TValue extends string>({
    label,
    choices,
    value,
    onChange,
    equalKeys = false,
    describedBy,
}: SegmentedChoiceProps<TValue>): ReactElement {
    const choose = (next: string) => {
        const chosen = choices.find((choice) => choice.value === next);
        if (chosen) {
            onChange(chosen.value);
        }
    };

    return (
        <RadioGroup.Root aria-label={label} aria-describedby={describedBy} value={value} onValueChange={choose}>
            <DawKeySlot size="panel" fullWidth={equalKeys}>
                {choices.map((choice) => (
                    <RadioGroup.Item key={choice.value} value={choice.value} asChild>
                        <Button variant="segment" size="panel-segment">
                            {choice.label}
                        </Button>
                    </RadioGroup.Item>
                ))}
            </DawKeySlot>
        </RadioGroup.Root>
    );
}

const DestinationRow = ({
    value,
    onChange,
}: {
    value: BounceOptions['destination'];
    onChange: (value: BounceOptions['destination']) => void;
}): ReactElement => {
    const captionId = useId();

    return (
        <NamedRow name="Destination">
            <SegmentedChoice
                label="Destination"
                choices={DESTINATION_CHOICES}
                value={value}
                onChange={onChange}
                describedBy={captionId}
                equalKeys
            />
            <p id={captionId} className="mt-[5px] text-caption leading-[15px] text-text-tertiary">
                {DESTINATION_CAPTIONS[value]}
            </p>
        </NamedRow>
    );
};

const SignalChainRow = ({
    options,
    onChange,
}: {
    options: BounceOptions;
    onChange: (options: BounceOptions) => void;
}): ReactElement => (
    <NamedRow name="Signal Chain">
        <div role="group" aria-label="Signal Chain" className="mt-[2px] flex flex-col gap-2.5">
            {SIGNAL_CHAIN_CHOICES.map((choice) => (
                <Row
                    key={choice.key}
                    as="label"
                    className="grid cursor-pointer grid-cols-[14px_1fr] gap-x-2 gap-y-0.5 text-choice-idle has-[:checked]:text-choice"
                >
                    <DawCompactCheckbox
                        checked={options[choice.key]}
                        onChange={(event) => onChange({ ...options, [choice.key]: event.target.checked })}
                    />
                    <span className="text-[13px] leading-[18px]">{choice.label}</span>
                    <span className="col-start-2 text-caption leading-[15px] text-text-tertiary">{choice.caption}</span>
                </Row>
            ))}
        </div>
    </NamedRow>
);

export const BounceOptionsDialog = ({
    track,
    open,
    onOpenChange,
    onConfirm,
}: BounceOptionsDialogProps): ReactElement => {
    const [options, setOptions] = useState<BounceOptions>({
        includeInserts: true,
        includeSends: false,
        includeAutomation: true,
        normalization: 'protection',
        tailHandling: 'auto',
        destination: 'new-track',
    });

    const handleConfirm = () => {
        onConfirm(options);
        onOpenChange(false);
    };

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            {/* The 1px border is part of the 480px, so the 23px side paddings put the content 24px in. */}
            <DialogContent
                frame="flush"
                showCloseButton={false}
                className="flex max-h-[calc(100dvh-2rem)] w-[480px] flex-col sm:max-w-[calc(100%-2rem)]"
            >
                <div className="pt-[18px] pr-[53px] pb-[13px] pl-[23px]">
                    <DialogTitle className="text-xl leading-[26px] font-light wrap-anywhere">
                        Bounce {track.name}
                    </DialogTitle>
                </div>

                <div className="flex min-h-0 scroll-py-2 flex-col gap-5 overflow-y-auto px-[23px] pb-5">
                    <DialogDescription className="text-caption leading-[15px] text-text-tertiary">
                        Render this track to a high-quality audio clip.
                    </DialogDescription>

                    <DestinationRow
                        value={options.destination}
                        onChange={(destination) => setOptions({ ...options, destination })}
                    />

                    <SignalChainRow options={options} onChange={setOptions} />

                    <div className="flex flex-col gap-2.5">
                        <NamedRow name="Normalization">
                            <SegmentedChoice
                                label="Normalization"
                                choices={NORMALIZATION_CHOICES}
                                value={options.normalization}
                                onChange={(normalization) => setOptions({ ...options, normalization })}
                            />
                        </NamedRow>

                        <NamedRow name="Tail Handling">
                            <SegmentedChoice
                                label="Tail Handling"
                                choices={TAIL_HANDLING_CHOICES}
                                value={options.tailHandling}
                                onChange={(tailHandling) => setOptions({ ...options, tailHandling })}
                            />
                        </NamedRow>
                    </div>
                </div>

                <div aria-hidden="true" className="daw-groove-x h-0.5 shrink-0" />
                <Row justify="end" gap={3} className="px-[23px] py-[15px]">
                    <Button variant="ghost" onClick={() => onOpenChange(false)}>
                        Cancel
                    </Button>
                    <Button variant="primary" onClick={handleConfirm}>
                        Render
                    </Button>
                </Row>

                {/* Last in the document, so opening the dialog still puts focus on the chosen destination. */}
                <DialogClose asChild>
                    <Button variant="ghost" size="icon-sm" aria-label="Close" className="absolute top-4 right-[15px]">
                        <XIcon className="size-4" />
                    </Button>
                </DialogClose>
            </DialogContent>
        </Dialog>
    );
};
