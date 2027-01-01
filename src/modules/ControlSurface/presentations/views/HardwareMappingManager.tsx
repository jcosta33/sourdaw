import { type ChangeEvent, type ReactElement, useId, useLayoutEffect, useRef, useState } from 'react';

import { DawCompactSelect } from '#/components/daw/DawCompactSelect';
import { DawSettingGroup, DawSettingRow } from '#/components/daw/DawSettingRow';
import { Button } from '#/components/ui/button';
import { useStore } from '#/infra/store/useStore';
import { cn } from '#/utils/Styles/cn';
import { FORCED_EDGE_CLASS_NAME } from '#/utils/Styles/forcedEdge';

import { hardwareControllerStore } from '../../stores/hardwareControllerStore';
import { downloadHardwareMappings } from '../../useCases/hardware/downloadHardwareMappings';
import { importHardwareMappingsFile } from '../../useCases/hardware/importHardwareMappingsFile';

import type { ControllerProfile } from '../../models/ControllerProfile';

type MappingFeedback = { error: boolean; message: string };

const EMPTY_STATE = { connectedDevices: [], profiles: [] };
const HARDWARE_MAPPINGS_FACT = "Inspect and transfer this session's profile mappings.";
const IMPORT_FEEDBACK: Record<'imported' | 'rejected', MappingFeedback> = {
    imported: { error: false, message: 'Mappings imported.' },
    rejected: { error: true, message: 'Mapping file was not imported. Existing mappings were kept.' },
};
const EXPORT_FEEDBACK: Record<'ok' | 'failed', MappingFeedback> = {
    ok: { error: false, message: 'Mapping download started.' },
    failed: { error: true, message: 'Mapping file could not be exported.' },
};
const MAPPING_LIST_CLASS_NAME = cn(
    'daw-recess h-[312px] overflow-x-hidden overflow-y-auto rounded-sm px-3.5',
    'bg-[repeating-linear-gradient(180deg,transparent_0_25px,var(--color-border)_25px_26px)]',
    'outline-none focus-visible:ring-1 focus-visible:ring-ring',
    FORCED_EDGE_CLASS_NAME
);
const TABLE_HEAD_CELL_CLASS_NAME = 'h-[26px] p-0 text-[11px] leading-[26px] font-medium text-text-tertiary';
const TABLE_BODY_CELL_CLASS_NAME = 'h-[26px] p-0 text-xs leading-[26px] text-text-primary';

function formatMappingAction(action: ControllerProfile['mappings'][number]['action']): string {
    if (!action.target) {
        return action.type;
    }
    return `${action.type}: ${action.target}`;
}

function resolveStatusCaption(pending: boolean, feedback: MappingFeedback | null): ReactElement | undefined {
    if (pending) {
        return <span role="status">Reading mapping file…</span>;
    }
    if (!feedback) {
        return undefined;
    }
    return (
        <span
            role={feedback.error ? 'alert' : 'status'}
            className={feedback.error ? 'text-state-danger' : 'text-state-success'}
        >
            {feedback.message}
        </span>
    );
}

const HardwareMappingContent = ({ profile }: { profile: ControllerProfile | undefined }): ReactElement => {
    if (!profile) {
        return (
            <div className={MAPPING_LIST_CLASS_NAME}>
                <p className="text-xs leading-[26px] text-text-tertiary">No hardware profiles are available.</p>
            </div>
        );
    }
    if (profile.mappings.length === 0) {
        return (
            <div className={MAPPING_LIST_CLASS_NAME}>
                <p className="text-xs leading-[26px] text-text-tertiary">This profile has no mappings.</p>
            </div>
        );
    }
    return (
        <div
            className={MAPPING_LIST_CLASS_NAME}
            role="region"
            aria-label={`${profile.name} mappings`}
            // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- allow keyboard users to focus and scroll the overflow region
            tabIndex={0}
        >
            <table className="w-full border-collapse text-left">
                <caption className="sr-only">{profile.name} mappings</caption>
                <thead>
                    <tr>
                        <th scope="col" className={cn(TABLE_HEAD_CELL_CLASS_NAME, 'w-[166px]')}>
                            Control
                        </th>
                        <th scope="col" className={cn(TABLE_HEAD_CELL_CLASS_NAME, 'w-[120px]')}>
                            Channel
                        </th>
                        <th scope="col" className={TABLE_HEAD_CELL_CLASS_NAME}>
                            Action
                        </th>
                    </tr>
                </thead>
                <tbody>
                    {profile.mappings.map((mapping) => (
                        <tr key={mapping.id}>
                            <td className={TABLE_BODY_CELL_CLASS_NAME}>
                                {mapping.controlType} {mapping.controlIndex}
                            </td>
                            <td className={cn(TABLE_BODY_CELL_CLASS_NAME, 'tabular-nums')}>{mapping.channel}</td>
                            <td className={TABLE_BODY_CELL_CLASS_NAME}>{formatMappingAction(mapping.action)}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
};

function useHardwareMappingTransfer(profile: ControllerProfile | undefined) {
    const profileId = profile?.id;
    const selectedProfileIdRef = useRef(profileId);
    const importSequenceRef = useRef(0);
    const mountedRef = useRef(true);
    const inputRef = useRef<HTMLInputElement>(null);
    const [pending, setPending] = useState(false);
    const [feedback, setFeedback] = useState<MappingFeedback | null>(null);

    useLayoutEffect(() => {
        if (selectedProfileIdRef.current !== profileId) {
            selectedProfileIdRef.current = profileId;
            importSequenceRef.current += 1;
            setPending(false);
            setFeedback(null);
        }
    }, [profileId]);

    useLayoutEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            importSequenceRef.current += 1;
        };
    }, []);

    const resetForProfile = (nextProfileId: string): void => {
        importSequenceRef.current += 1;
        selectedProfileIdRef.current = nextProfileId;
        setPending(false);
        setFeedback(null);
    };

    const importFile = (event: ChangeEvent<HTMLInputElement>): void => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file || !profile) {
            return;
        }
        const sequence = ++importSequenceRef.current;
        const targetId = profile.id;
        const isCurrent = (): boolean =>
            mountedRef.current && sequence === importSequenceRef.current && selectedProfileIdRef.current === targetId;
        setPending(true);
        setFeedback(null);
        void importHardwareMappingsFile(targetId, file, isCurrent).then((result) => {
            if (!isCurrent()) {
                return;
            }
            setPending(false);
            if (result === 'cancelled') {
                return;
            }
            setFeedback(IMPORT_FEEDBACK[result]);
        });
    };

    const exportFile = (): void => {
        if (!profile) {
            return;
        }
        const downloaded = downloadHardwareMappings(profile.id);
        setFeedback(downloaded ? EXPORT_FEEDBACK.ok : EXPORT_FEEDBACK.failed);
    };

    return { inputRef, pending, feedback, resetForProfile, importFile, exportFile };
}

export const HardwareMappingManager = (): ReactElement => {
    const state = useStore(hardwareControllerStore, EMPTY_STATE);
    const [selectedId, setSelectedId] = useState('');
    const infoId = useId();
    const profile = state.profiles.find((candidate) => candidate.id === selectedId) ?? state.profiles[0];
    const profileId = profile?.id;
    const transfer = useHardwareMappingTransfer(profile);

    const selectProfile = (event: ChangeEvent<HTMLSelectElement>): void => {
        setSelectedId(event.target.value);
        transfer.resetForProfile(event.target.value);
    };

    return (
        <DawSettingGroup>
            <DawSettingRow
                label="Hardware Mappings"
                info={{ id: infoId, text: HARDWARE_MAPPINGS_FACT }}
                caption={resolveStatusCaption(transfer.pending, transfer.feedback)}
            >
                <DawCompactSelect
                    size="slot"
                    tone="inset"
                    className="min-w-0 flex-1"
                    aria-label="Hardware profile"
                    aria-describedby={infoId}
                    value={profileId ?? ''}
                    onChange={selectProfile}
                    disabled={state.profiles.length === 0}
                >
                    {state.profiles.length === 0 ? <option value="">No profiles</option> : null}
                    {state.profiles.map((candidate) => (
                        <option key={candidate.id} value={candidate.id}>
                            {candidate.name}
                        </option>
                    ))}
                </DawCompactSelect>
                <Button
                    type="button"
                    variant="default"
                    size="sm"
                    disabled={!profile}
                    onClick={() => transfer.inputRef.current?.click()}
                >
                    Import mappings
                </Button>
                <Button type="button" variant="default" size="sm" disabled={!profile} onClick={transfer.exportFile}>
                    Export mappings
                </Button>
                <input
                    ref={transfer.inputRef}
                    type="file"
                    accept=".json,application/json"
                    aria-label="Mapping JSON file"
                    className="sr-only"
                    tabIndex={-1}
                    disabled={!profile}
                    onChange={transfer.importFile}
                />
            </DawSettingRow>
            <HardwareMappingContent profile={profile} />
        </DawSettingGroup>
    );
};
