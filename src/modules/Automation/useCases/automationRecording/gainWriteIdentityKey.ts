import { type RecordingSession } from './recordingSessionState';

export function gainWriteIdentityKey(identity: NonNullable<RecordingSession['gainWriteIdentity']>): string {
    return JSON.stringify([identity.rootIdentity, identity.laneId, identity.laneObjectId]);
}
