import { type ReactElement } from 'react';

import { type AutomationStoreState } from '#/modules/Automation/stores';
import { insertAutomationLanePoints } from '#/modules/Automation/useCases';

import { type TakeRowProps } from './takeRowProps';

type Props = {
    lane: AutomationStoreState['lanes'][number] | undefined;
    RowView: (props: TakeRowProps) => ReactElement;
};

export const GainAutomationPassRows = ({ lane, RowView }: Props): ReactElement | null => {
    const comp = lane?.writePassComp;
    if (!lane || !comp || comp.passes.length === 0) {
        return null;
    }
    const minBeat = Math.min(...comp.passes.map((pass) => pass.startBeat));
    const maxBeat = Math.max(...comp.passes.map((pass) => pass.endBeat));
    const originalCount = comp.passes.filter((pass) => pass.kind === 'original').length;
    let recordedNumber = 0;
    let originalNumber = 0;
    return (
        <div aria-label="Gain automation passes">
            <div className="px-3 py-1 text-[10px] font-semibold text-foreground/80">
                Gain automation · {comp.passes.length} passes · {comp.selection.length} selected regions
            </div>
            {comp.passes.map((pass) => {
                let name: string;
                if (pass.kind === 'original') {
                    originalNumber += 1;
                    name = originalCount === 1 ? 'Original Gain' : `Original Gain ${originalNumber}`;
                } else {
                    recordedNumber += 1;
                    name = `Gain pass ${recordedNumber}`;
                }
                const selected = comp.selection.filter((region) => region.passId === pass.id);
                const wholePassSelected = selected[0]?.startBeat === pass.startBeat && selected.at(-1)?.endBeat === pass.endBeat &&
                    selected.every((region, index) => index === 0 || selected[index - 1]?.endBeat === region.startBeat);
                const select = (startBeat: number, endBeat: number): void => {
                    void insertAutomationLanePoints(lane, {
                        kind: 'recorded-pass-region', passId: pass.id, startBeat, endBeat,
                    });
                };
                return (
                    <RowView
                        key={pass.id}
                        take={{ name, startBeat: pass.startBeat, endBeat: pass.endBeat }}
                        minBeat={minBeat}
                        maxBeat={maxBeat}
                        sounding={{ startBeat: pass.startBeat, endBeat: pass.endBeat }}
                        isActive={wholePassSelected}
                        selectedRegions={selected}
                        promoteLabel={`Comp ${name} across its full pass`}
                        onPromote={() => select(pass.startBeat, pass.endBeat)}
                        onCreateRegion={select}
                    />
                );
            })}
            {comp.selection.map((region) => (
                <div key={`${region.startBeat}-${region.endBeat}`} className="sr-only">
                    Selected Gain region {region.startBeat.toFixed(2)}–{region.endBeat.toFixed(2)}
                </div>
            ))}
        </div>
    );
};
