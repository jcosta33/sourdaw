import { type ReactElement } from 'react';

import { DawMicroBadge } from '#/components/daw/DawMicroBadge';
import { Button } from '#/components/ui/button';
import { cn } from '#/utils/Styles/cn';

import { type BranchLineageGraph } from '../helpers/branchLineageLayout';

const SVG_HEAR_PATH =
    'M2.4 6.2H4.8L8 3.4V12.6L4.8 9.8H2.4ZM10.4 5.8A3.4 3.4 0 0 1 10.4 10.2M12.2 3.8A6.2 6.2 0 0 1 12.2 12.2';
const SVG_TRASH_PATH = 'M3 4.4H13M6.2 4.2V2.6H9.8V4.2M4.3 4.6 4.9 13.4H11.1L11.7 4.6';

export type BranchLaneItem = {
    branchId: string;
    name: string;
    subtitle: string;
    isMain: boolean;
    isActive: boolean;
    isUnreadable: boolean;
};

const BranchLineageSvg = ({ graph }: { graph: BranchLineageGraph }): ReactElement => (
    <svg
        className="branches-graph"
        width={graph.width}
        height={graph.height}
        viewBox={`0 0 ${graph.width} ${graph.height}`}
        preserveAspectRatio="none"
        fill="none"
        aria-hidden="true"
    >
        {graph.dimPaths.map((pathData) => (
            <path key={pathData} d={pathData} stroke="var(--branches-rail-rest)" strokeWidth={1.5} />
        ))}
        {graph.litPaths.map((pathData) => (
            <path key={pathData} d={pathData} stroke="var(--branches-rail-lit)" strokeWidth={2} />
        ))}
        {graph.dimDots.map((dot) => (
            <circle key={`${dot.cx}-${dot.cy}`} cx={dot.cx} cy={dot.cy} r={3} fill="var(--branches-rail-rest)" />
        ))}
        {graph.litDots.map((dot) => (
            <circle key={`${dot.cx}-${dot.cy}`} cx={dot.cx} cy={dot.cy} r={3} fill="var(--branches-rail-lit)" />
        ))}
    </svg>
);

type BranchLaneControlsProps = {
    item: BranchLaneItem;
    activeBranchName: string;
    isSwitching: boolean;
    isSwitchingThis: boolean;
    isMerging: boolean;
    onSwitch: () => void;
    onMerge: () => void;
    onDelete: () => void;
};

const BranchLaneControls = ({
    item,
    activeBranchName,
    isSwitching,
    isSwitchingThis,
    isMerging,
    onSwitch,
    onMerge,
    onDelete,
}: BranchLaneControlsProps): ReactElement => {
    const switchLabel = item.isUnreadable ? `Switch to ${item.name} (unreadable)` : `Switch to ${item.name}`;
    const mergeLabel = item.isUnreadable
        ? `Merge ${item.name} into ${activeBranchName} (unreadable)`
        : `Merge ${item.name} into ${activeBranchName}`;
    const unreadableTitle = item.isUnreadable ? 'Branch could not be read from storage' : undefined;
    const mergeTitle = unreadableTitle ?? `Merge ${item.name} into ${activeBranchName}`;
    const switchText = isSwitchingThis ? 'Switching…' : 'Switch';

    return (
        <>
            <Button
                size="sm"
                data-branch-switch="true"
                className="branches-lane-switch px-2.5 text-xs leading-4 text-text-primary"
                aria-label={switchLabel}
                title={unreadableTitle}
                disabled={item.isUnreadable || isSwitching}
                onClick={onSwitch}
            >
                {switchText}
            </Button>
            <Button
                size="sm"
                className="branches-lane-action px-2.5 text-xs leading-4"
                aria-label={mergeLabel}
                title={mergeTitle}
                disabled={item.isUnreadable || isSwitching || isMerging}
                onClick={onMerge}
            >
                Merge
            </Button>
            {!item.isMain ? (
                <Button
                    variant="ghost"
                    size="icon-sm"
                    className="branches-lane-action text-text-tertiary hover:bg-transparent hover:text-text-primary"
                    aria-label={`Delete ${item.name}`}
                    title={`Delete ${item.name}`}
                    disabled={isSwitching}
                    onClick={onDelete}
                >
                    <svg
                        className="block size-3.5 shrink-0 fill-none stroke-current"
                        viewBox="0 0 16 16"
                        strokeWidth={1.37}
                        strokeLinejoin="round"
                        aria-hidden="true"
                    >
                        <path d={SVG_TRASH_PATH} />
                    </svg>
                </Button>
            ) : (
                <span className="w-[26px] shrink-0" aria-hidden="true" />
            )}
        </>
    );
};

type BranchLaneRowProps = {
    item: BranchLaneItem;
    activeBranchName: string;
    isGuest: boolean;
    isSwitching: boolean;
    isSwitchingThis: boolean;
    isMerging: boolean;
    onSwitch: () => void;
    onMerge: () => void;
    onDelete: () => void;
};

const BranchLaneRow = ({
    item,
    activeBranchName,
    isGuest,
    isSwitching,
    isSwitchingThis,
    isMerging,
    onSwitch,
    onMerge,
    onDelete,
}: BranchLaneRowProps): ReactElement => {
    const isSwitchable = !item.isActive && !isGuest && !item.isUnreadable && !isSwitching;

    return (
        <div
            className={cn(
                'branches-lane',
                item.isActive && 'branches-lane-active',
                isSwitchable && 'branches-lane-switchable'
            )}
            aria-current={item.isActive ? 'true' : undefined}
            title={item.subtitle}
        >
            <div className="min-w-0 flex-1">
                <h2 className="branches-lane-name truncate">{item.name}</h2>
                <p className="branches-lane-meta truncate" title={item.subtitle}>
                    {item.subtitle}
                </p>
            </div>
            {item.isUnreadable ? <DawMicroBadge tone="danger">Unreadable</DawMicroBadge> : null}
            {item.isActive ? (
                <span className="inline-flex shrink-0 items-center gap-2 pr-2 text-xs leading-4 text-text-primary">
                    <svg
                        className="block size-4 shrink-0 fill-none stroke-current"
                        viewBox="0 0 16 16"
                        strokeWidth={1.2}
                        strokeLinejoin="round"
                        aria-hidden="true"
                    >
                        <path d={SVG_HEAR_PATH} />
                    </svg>
                    You hear this one
                </span>
            ) : null}
            {!item.isActive && !isGuest ? (
                <BranchLaneControls
                    item={item}
                    activeBranchName={activeBranchName}
                    isSwitching={isSwitching}
                    isSwitchingThis={isSwitchingThis}
                    isMerging={isMerging}
                    onSwitch={onSwitch}
                    onMerge={onMerge}
                    onDelete={onDelete}
                />
            ) : null}
        </div>
    );
};

type BranchLaneListProps = {
    items: readonly BranchLaneItem[];
    activeBranchName: string;
    graph: BranchLineageGraph;
    isGuest: boolean;
    switchingBranchId: string | null;
    isMerging: boolean;
    onSwitch: (branchId: string) => void;
    onMerge: (branchId: string) => void;
    onDelete: (branchId: string) => void;
};

export const BranchLaneList = ({
    items,
    activeBranchName,
    graph,
    isGuest,
    switchingBranchId,
    isMerging,
    onSwitch,
    onMerge,
    onDelete,
}: BranchLaneListProps): ReactElement => {
    const isSwitching = switchingBranchId !== null;

    return (
        <div className={cn('branches-lanes', items.length > 6 && 'branches-lanes-scroll')}>
            <BranchLineageSvg graph={graph} />
            {items.map((item) => (
                <BranchLaneRow
                    key={item.branchId}
                    item={item}
                    activeBranchName={activeBranchName}
                    isGuest={isGuest}
                    isSwitching={isSwitching}
                    isSwitchingThis={switchingBranchId === item.branchId}
                    isMerging={isMerging}
                    onSwitch={() => onSwitch(item.branchId)}
                    onMerge={() => onMerge(item.branchId)}
                    onDelete={() => onDelete(item.branchId)}
                />
            ))}
        </div>
    );
};
