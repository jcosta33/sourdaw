import { type ReactElement } from 'react';

import { Button } from '#/components/ui/button';
import { DisabledFeatureWrapper } from '#/components/ui/disabled-feature-wrapper';
import { cn } from '#/utils/Styles/cn';

import { type LoopSlotCellDescription } from '../helpers/describeLoopSlotCell';

type LoopSlotRecordKeyProps = {
    recordKey: LoopSlotCellDescription['recordKey'];
    label: string;
    onPress: () => void;
};

/** A slot's wide key: it starts a capture, or finishes the one that is running. */
export const LoopSlotRecordKey = ({ recordKey, label, onPress }: LoopSlotRecordKeyProps): ReactElement => {
    const finishes = recordKey.word === 'Finish';

    return (
        <div className="absolute top-[5px] left-[146px]">
            <DisabledFeatureWrapper
                disabled={recordKey.disabledReason !== null}
                reason={recordKey.disabledReason ?? ''}
            >
                {() => (
                    <Button
                        size="panel"
                        lamp={false}
                        data-finish={finishes ? true : undefined}
                        className="w-[74px] px-0 data-[finish]:daw-key-on data-[finish]:[--key-text:var(--color-text-primary)]"
                        aria-label={label}
                        disabled={recordKey.disabled}
                        onClick={(event) => {
                            if (event.detail <= 1) {
                                onPress();
                            }
                        }}
                        onKeyDown={(event) => {
                            if (event.repeat && (event.key === 'Enter' || event.key === ' ')) {
                                event.preventDefault();
                            }
                        }}
                    >
                        <span
                            aria-hidden="true"
                            data-record-dot={finishes ? 'filled' : 'ring'}
                            className={cn(
                                'size-[9px] shrink-0 rounded-full border-[1.2px]',
                                finishes
                                    ? 'border-loop-record bg-loop-record forced-colors:border-[Highlight] forced-colors:bg-[Highlight]'
                                    : 'border-current'
                            )}
                        />
                        {recordKey.word}
                    </Button>
                )}
            </DisabledFeatureWrapper>
        </div>
    );
};
