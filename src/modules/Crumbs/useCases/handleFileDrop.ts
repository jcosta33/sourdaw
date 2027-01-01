/**
 * Handle file drop events on the crumbs panel.
 * Supports both browser File API and native file paths.
 * Auto-detects sample category and suggests appropriate mode.
 */

import { logger } from '#/infra/logger/appLogger';
import { isAudioFile } from '#/utils/audioFileExtensions';

import { getDroppedCrumbsFilePath } from '../repositories/get-dropped-crumbs-file-path';
import { isCrumbsNativeAvailable } from '../repositories/is-crumbs-native-available';
import { crumbsSampleProjectAccess } from '../stores/crumbsSampleProjectAccess';
import { readLatestCrumbsSampleLoadSequence } from '../stores/sampleLoadGate';

import { loadSampleFromPath } from './loadSample';
import { switchCrumbsMode } from './setCrumbsMode';

import type { SampleCategory, CrumbsMode } from '../models/CrumbsTypes';

type CrumbsDropFeedback = 'load-failed' | 'unsupported';

function categoryToMode(category: SampleCategory): CrumbsMode {
    switch (category) {
        case 'percussive':
            return 'drum';
        case 'loop':
            return 'slice';
        case 'tonal':
            return 'quick';
        case 'unknown':
        default:
            return 'quick';
    }
}

async function loadDroppedCrumbsSample(instanceId: string, file: File): Promise<CrumbsDropFeedback | undefined> {
    const captureOwner = crumbsSampleProjectAccess.current;
    if (!captureOwner) {
        return undefined;
    }
    const owner = captureOwner(instanceId);
    if (owner === null) {
        return undefined;
    }
    function isCurrentOwner(): boolean {
        return crumbsSampleProjectAccess.current === captureOwner && captureOwner?.(instanceId) === owner;
    }

    let sequence = readLatestCrumbsSampleLoadSequence(instanceId);
    function isCurrentDrop(): boolean {
        return isCurrentOwner() && readLatestCrumbsSampleLoadSequence(instanceId) === sequence;
    }

    let readAcceptedCategory: Awaited<ReturnType<typeof loadSampleFromPath>>;
    try {
        const filePath = await getDroppedCrumbsFilePath({ file });
        if (!isCurrentOwner()) {
            return undefined;
        }
        if (!filePath) {
            return isCurrentDrop() ? 'load-failed' : undefined;
        }

        const load = loadSampleFromPath(instanceId, filePath);
        sequence = readLatestCrumbsSampleLoadSequence(instanceId);
        readAcceptedCategory = await load;
    } catch (error) {
        if (!isCurrentDrop()) {
            return undefined;
        }
        logger.warn('[Crumbs] Could not load the dropped sample:', error);
        return 'load-failed';
    }

    if (!isCurrentOwner()) {
        return undefined;
    }
    const category = readAcceptedCategory?.();
    if (category !== undefined) {
        await switchCrumbsMode(instanceId, categoryToMode(category));
    }
    return undefined;
}

export async function handleCrumbsFileDrop(
    instanceId: string,
    event: DragEvent
): Promise<CrumbsDropFeedback | undefined> {
    event.preventDefault();
    event.stopPropagation();

    const files = event.dataTransfer?.files;
    if (!files || files.length === 0) {
        return undefined;
    }

    const file = files[0];
    if (!file || !isAudioFile(file.name)) {
        return undefined;
    }

    if (!isCrumbsNativeAvailable()) {
        logger.warn(
            '[Crumbs] File drop is only supported in the desktop app. Use the sample browser to load audio on web.'
        );
        return 'unsupported';
    }

    return loadDroppedCrumbsSample(instanceId, file);
}
