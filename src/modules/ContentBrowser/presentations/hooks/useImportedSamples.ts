import { useEffect, useRef, useState } from 'react';

import { decodeAudioFileBuffer } from '#/modules/AudioEngine/useCases';
import { importedSampleLibrary } from '#/modules/SampleLibrary/useCases';
import { isAudioFile } from '#/utils/audioFileExtensions';
import { confirmUser } from '#/utils/Notification/confirmUser';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type SampleItem } from '../components/Sidebar/sidebarConstants';

type ImportedRow = Awaited<ReturnType<ReturnType<typeof importedSampleLibrary>['list']>>[number];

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
    const mounted = useRef(false);

    useEffect(() => {
        let current = true;
        mounted.current = true;
        void importedSampleLibrary().list().then((rows) => {
            if (current) {
                setSamples(rows.map(toSample));
                setStatus('ready');
            }
        }).catch(() => {
            if (current) {
                setStatus('failed');
            }
        });
        return () => {
            current = false;
            mounted.current = false;
        };
    }, []);

    const importFiles = async (files: ArrayLike<File> | null): Promise<void> => {
        if (!files || status !== 'ready') {
            return;
        }
        for (const file of Array.from(files)) {
            if (!mounted.current) {
                return;
            }
            if (!file.type.startsWith('audio/') && !isAudioFile(file.name)) {
                notifyUser(`Failed to import "${file.name}" — unsupported format or corrupt file`, 'error');
                continue;
            }
            let duration: number;
            try {
                duration = (await decodeAudioFileBuffer(file)).duration;
            } catch {
                if (mounted.current) {
                    notifyUser(`Failed to import "${file.name}" — unsupported format or corrupt file`, 'error');
                }
                continue;
            }
            if (!mounted.current) {
                return;
            }
            try {
                const row = await importedSampleLibrary().import(file, duration);
                if (mounted.current) {
                    setSamples((previous) => [...previous, toSample(row)]);
                }
            } catch {
                notifyUser(`Could not save "${file.name}" to your imported library.`, 'error');
            }
        }
    };

    const remove = async (sample: SampleItem): Promise<void> => {
        const confirmed = await confirmUser({
            title: `Remove "${sample.name}" from Imported?`,
            message: 'This removes the local library copy. Clips already in projects remain unchanged.',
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

    return { samples, status, importFiles, remove };
}
