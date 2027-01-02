import { useEffect, useRef, useState } from 'react';

import { importedSampleLibrary } from '#/modules/SampleLibrary/useCases';
import { confirmUser } from '#/utils/Notification/confirmUser';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { importLibrarySample } from '../../useCases/importLibrarySample';
import { type SampleItem } from '../components/Sidebar/sidebarConstants';

type ImportedRow = Awaited<ReturnType<ReturnType<typeof importedSampleLibrary>['list']>>['rows'][number];

function toSample(row: ImportedRow): SampleItem {
    const seconds = Math.round(row.durationSeconds);
    return {
        id: row.id,
        name: row.filename.replace(/\.[^.]+$/, ''),
        category: 'Imported',
        duration: `${Math.floor(seconds / 60)}:${(seconds % 60).toString().padStart(2, '0')}`,
        durationSeconds: row.durationSeconds,
    };
}

export function useImportedSamples() {
    const [samples, setSamples] = useState<SampleItem[]>([]);
    const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');
    const [unreadableCount, setUnreadableCount] = useState(0);
    const mounted = useRef(false);

    useEffect(() => {
        let current = true;
        mounted.current = true;
        async function load(): Promise<void> {
            try {
                const result = await importedSampleLibrary().list();
                if (current) {
                    setSamples(result.rows.map(toSample));
                    setUnreadableCount(result.unreadableCount);
                    setStatus('ready');
                }
            } catch {
                if (current) {
                    setStatus('failed');
                }
            }
        }
        void load();
        return () => {
            current = false;
            mounted.current = false;
        };
    }, []);

    const importFiles = async (files: ArrayLike<File> | null): Promise<void> => {
        if (!files || files.length === 0) {
            return;
        }
        if (status !== 'ready') {
            notifyUser(
                status === 'loading'
                    ? 'Imported samples are still loading. Try again when loading finishes.'
                    : 'Imported samples could not be read. Reload before importing.',
                'error'
            );
            return;
        }
        const isCurrent = () => mounted.current;
        for (const file of Array.from(files)) {
            if (!isCurrent()) {
                return;
            }
            const result = await importLibrarySample(file, isCurrent);
            if (!isCurrent() || result.status === 'cancelled') {
                return;
            }
            if (result.status === 'invalid') {
                notifyUser(`Failed to import "${file.name}" — unsupported format or corrupt file`, 'error');
                continue;
            }
            if (result.status === 'save-failed') {
                notifyUser(`Could not save "${file.name}" to your imported library.`, 'error');
                continue;
            }
            setSamples((previous) => [...previous, toSample(result.row)]);
        }
    };

    const remove = async (sample: SampleItem): Promise<void> => {
        const confirmed = await confirmUser({
            title: `Remove "${sample.name}" from Imported?`,
            message: 'This removes the local library copy. Clips you already placed keep their audio.',
            confirmLabel: 'Remove',
            variant: 'danger',
        });
        if (!confirmed) {
            return;
        }
        try {
            await importedSampleLibrary().remove(sample.id);
            if (mounted.current) {
                setSamples((previous) => previous.filter((row) => row.id !== sample.id));
            }
        } catch {
            notifyUser(`Could not remove "${sample.name}" from your imported library.`, 'error');
        }
    };

    return { samples, status, unreadableCount, importFiles, remove };
}
