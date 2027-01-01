import { listRecoverableRecordings as listRecoverableRecordingsRepo } from '../../repositories/audioRecorder/listRecoverableRecordings';

/** List crashed recording takes in OPFS that are unlocked, non-expired, and contain whole audio frames. */
export function listRecoverableRecordings(
    projectId?: Parameters<typeof listRecoverableRecordingsRepo>[0]
): ReturnType<typeof listRecoverableRecordingsRepo> {
    return listRecoverableRecordingsRepo(projectId);
}
