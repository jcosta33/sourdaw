import { type ReactElement, useEffect, useRef, useState } from 'react';

import { DawSearchInput } from '#/components/daw/DawSearchInput';
import { Row, Stack } from '#/components/layout';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';
import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { type AutomationStoreState, automationStore } from '#/modules/Automation/stores';
import {
    defaultExternalPluginActivationState,
    defaultExternalPluginParameterState,
    defaultExternalPluginRestoreFailureState,
    defaultPluginScanState,
    externalPluginActivationStore,
    type ExternalPluginParameter,
    externalPluginParameterStore,
    externalPluginRestoreFailureStore,
    pluginScanStore,
} from '#/modules/PluginHost/stores';
import {
    hasUnresolvedExternalPluginRestoreFailure,
    findScannedPluginForDevice,
    refreshExternalPluginParameters,
} from '#/modules/PluginHost/useCases';
import { transportStore } from '#/modules/Transport/stores';
import { getDeviceAutomationOwnerId, getDeviceAutomationParameterId } from '#/utils/automationDeviceTarget';
import { cn } from '#/utils/Styles/cn';

import { type Device } from '../../../models/TrackViewTypes';
import {
    buildExternalPluginParameterRows,
    type ExternalPluginParameterStatus,
    filterExternalPluginParameterRows,
    resolveExternalPluginParameterStatus,
} from '../../helpers/externalPluginParameterRows';

import { ExternalPluginRow } from './ExternalPluginRow';
import { ExternalPluginWaysOut } from './ExternalPluginWaysOut';

const PAGE_SIZE = 50;

/** Sorted, comma-joined plugin parameter ids that any lane on this device, track-level or clip-level, drives. */
function selectAutomatedIdsKey(state: AutomationStoreState | null, deviceId: string): string {
    const ids = new Set<number>();
    for (const lane of state?.lanes ?? []) {
        if (getDeviceAutomationOwnerId(lane.parameterId) !== deviceId) {
            continue;
        }
        const parameterId = Number(getDeviceAutomationParameterId(lane.parameterId));
        if (Number.isInteger(parameterId)) {
            ids.add(parameterId);
        }
    }
    return [...ids].sort((a, b) => a - b).join(',');
}

function parseAutomatedIdsKey(key: string): ReadonlySet<number> {
    return new Set(key === '' ? [] : key.split(',').map(Number));
}

function pluralParameters(count: number): string {
    return count === 1 ? '1 parameter' : `${String(count)} parameters`;
}

type ParameterCounts = {
    shown: number;
    matched: number;
    total: number;
};

function describeCount({ shown, matched, total }: ParameterCounts): string {
    if (shown < matched) {
        return `1 to ${String(shown)} of ${String(matched)}`;
    }
    if (matched === total) {
        return pluralParameters(total);
    }
    return `${String(matched)} of ${pluralParameters(total)}`;
}

/** The filter, the number of rows shown, and where focus goes when Show more reveals the next ones. */
const useParameterPages = () => {
    const [query, setQuery] = useState('');
    const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
    const listRef = useRef<HTMLUListElement>(null);
    const focusIndexAfterRevealRef = useRef<number | null>(null);

    // Revealing a page can unmount the focused Show more button; move focus to the first revealed control.
    useEffect(() => {
        const index = focusIndexAfterRevealRef.current;
        if (index === null) {
            return;
        }
        focusIndexAfterRevealRef.current = null;
        const revealed = listRef.current?.children[index];
        revealed?.querySelector<HTMLElement>('[role="slider"], [role="switch"]')?.focus();
    }, [visibleCount]);

    const changeQuery = (next: string): void => {
        setQuery(next);
        setVisibleCount(PAGE_SIZE);
    };

    const revealMore = (shownCount: number): void => {
        focusIndexAfterRevealRef.current = shownCount;
        setVisibleCount(visibleCount + PAGE_SIZE);
    };

    return { query, visibleCount, listRef, changeQuery, revealMore };
};

type ParameterTableProps = {
    instanceId: string;
    deviceId: string;
    parameters: readonly ExternalPluginParameter[];
    valuesAreNormalized: boolean;
    automatedIds: ReadonlySet<number>;
    pages: ReturnType<typeof useParameterPages>;
    announcement: string;
    onAnnounce: (message: string) => void;
};

const ParameterTable = ({
    instanceId,
    deviceId,
    parameters,
    valuesAreNormalized,
    automatedIds,
    pages,
    announcement,
    onAnnounce,
}: ParameterTableProps): ReactElement => {
    const rows = filterExternalPluginParameterRows(
        buildExternalPluginParameterRows(parameters, { valuesAreNormalized }),
        pages.query
    );
    const shown = rows.slice(0, pages.visibleCount);
    const settledById = new Map(parameters.map((parameter) => [parameter.id, parameter]));
    const remaining = rows.length - shown.length;

    return (
        <Stack gap={2.5} data-testid="external-plugin-parameters">
            <Row gap={3}>
                <DawSearchInput
                    value={pages.query}
                    onChange={pages.changeQuery}
                    size="micro"
                    placeholder="Filter parameters"
                    aria-label="Filter parameters"
                    containerClassName="h-[26px] flex-1 [&>svg]:size-[13px]"
                />
                <div role="status" className="shrink-0">
                    <span className="text-xs leading-4 tabular-nums text-text-tertiary">
                        {describeCount({ shown: shown.length, matched: rows.length, total: parameters.length })}
                    </span>
                </div>
            </Row>
            <div role="status" className="sr-only" data-testid="parameter-announcements">
                {announcement}
            </div>
            <ul ref={pages.listRef} className="flex flex-col @max-[275px]:gap-1.5" aria-label="Plugin parameters">
                {shown.map((row) => (
                    <ExternalPluginRow
                        key={row.id}
                        instanceId={instanceId}
                        deviceId={deviceId}
                        automated={automatedIds.has(row.id)}
                        settledParameter={settledById.get(row.id)}
                        row={row}
                        onAnnounce={onAnnounce}
                    />
                ))}
            </ul>
            {remaining > 0 && (
                <Button
                    type="button"
                    size="bar"
                    lamp={false}
                    className="self-start"
                    onClick={() => pages.revealMore(shown.length)}
                >
                    {`Show ${String(Math.min(PAGE_SIZE, remaining))} more`}
                </Button>
            )}
        </Stack>
    );
};

type StatusSentenceProps = {
    status: Exclude<ExternalPluginParameterStatus, { kind: 'list' }>;
};

const StatusSentence = ({ status }: StatusSentenceProps): ReactElement => (
    <div role="status">
        <span
            className={cn(
                'block break-words text-xs leading-4',
                status.kind === 'failed' ? 'text-destructive' : 'text-text-tertiary'
            )}
        >
            {status.message}
        </span>
    </div>
);

/**
 * The marker is read from plain module memory, which React's compiler cannot see change, so the
 * caller keys this by the marker store's version: a mark or clear remounts it and re-reads the marker.
 */
const RestoreFailureNotice = ({ instanceId }: { instanceId: string }): ReactElement | null => {
    if (!hasUnresolvedExternalPluginRestoreFailure(instanceId)) {
        return null;
    }
    return (
        <div role="status">
            <span className="block text-xs leading-4 text-text-tertiary">
                This plugin&apos;s saved state could not be restored. Changes made here will not be saved with the
                project until its saved state is replaced.
            </span>
        </div>
    );
};

/**
 * Host-side automation writes are not echoed as edits, so the store holds the pre-play value; on each
 * stop edge (and on mount) re-read what the plugin actually holds. A patch is not an edit.
 */
const useRefreshAfterAutomatedPlayback = (
    instanceId: string | undefined,
    automatedIdsKey: string,
    isPlaying: boolean
): void => {
    const hadAutomationRef = useRef(false);
    useEffect(() => {
        if (automatedIdsKey !== '') {
            hadAutomationRef.current = true;
        }
        if (isPlaying || !instanceId) {
            return;
        }
        // A list that never had automation has nothing the host could have moved; losing the last lane
        // still re-reads, because the row holds a followed value the store does not have.
        if (automatedIdsKey === '' && !hadAutomationRef.current) {
            return;
        }
        void refreshExternalPluginParameters(instanceId);
    }, [isPlaying, automatedIdsKey, instanceId]);
};

type ExternalPluginParameterListProps = {
    trackId: string;
    device: Device;
};

export const ExternalPluginParameterList = ({ trackId, device }: ExternalPluginParameterListProps): ReactElement => {
    const scanState = useStore(pluginScanStore, defaultPluginScanState);
    const activationState = useStore(externalPluginActivationStore, defaultExternalPluginActivationState);
    const parameterState = useStore(externalPluginParameterStore, defaultExternalPluginParameterState);
    // The marker set is plain module memory; the store's version is the render signal for it.
    const restoreFailure = useStore(externalPluginRestoreFailureStore, defaultExternalPluginRestoreFailureState);
    const automatedIdsKey = useStoreSelector(automationStore, (state) => selectAutomatedIdsKey(state, device.id));
    const isPlaying = useStoreSelector(transportStore, (state) => state?.isPlaying ?? false);
    const pages = useParameterPages();
    const [announcement, setAnnouncement] = useState('');

    const instanceId = device.externalInstanceId;
    const scanned = findScannedPluginForDevice(device, scanState.scannedPlugins);
    const snapshot = instanceId ? parameterState.byInstanceId[instanceId] : undefined;
    const automatedIds = parseAutomatedIdsKey(automatedIdsKey);
    // The host reports VST3 values normalized, so the unit does not describe the plain number a plugin with
    // no display text falls back to.
    const valuesAreNormalized = scanned?.format.toLowerCase() === 'vst3';
    useRefreshAfterAutomatedPlayback(instanceId, automatedIdsKey, isPlaying);

    const status = resolveExternalPluginParameterStatus({
        device,
        pluginSupported: scanned !== undefined,
        activation: instanceId ? activationState.byInstanceId[instanceId] : undefined,
        parameterCount: snapshot?.parameters.length,
    });

    return (
        <Stack className="gap-4.5">
            <Stack gap={2} className="empty:hidden">
                {status.kind === 'list' ? null : <StatusSentence status={status} />}
                {status.kind === 'list' && instanceId ? (
                    <RestoreFailureNotice key={restoreFailure.version} instanceId={instanceId} />
                ) : null}
                <ExternalPluginWaysOut trackId={trackId} device={device} />
            </Stack>
            {status.kind === 'list' && instanceId && snapshot ? (
                <ParameterTable
                    instanceId={instanceId}
                    deviceId={device.id}
                    parameters={snapshot.parameters}
                    valuesAreNormalized={valuesAreNormalized}
                    automatedIds={automatedIds}
                    pages={pages}
                    announcement={announcement}
                    onAnnounce={setAnnouncement}
                />
            ) : null}
        </Stack>
    );
};
