import { type GlutenPatch } from '../../models/GlutenPatch';

import { type GlutenPreviewOwner } from './restingGlutenValue';

type GlutenPatchKey = keyof GlutenPatch;
type GlutenPatchValue = GlutenPatch[GlutenPatchKey];

type ParameterPreview = { panel: GlutenPatchValue; engine: number };

export type ParameterMove = {
    sequence: number;
    generation: number;
    owner: GlutenPreviewOwner;
    preview: ParameterPreview | undefined;
    truthRevision: number;
    truthEncoded: number | undefined;
    gestureId: number | null;
    heldByCommits: number;
};

export type GlutenCommitMove = Pick<ParameterMove, 'sequence' | 'generation' | 'owner'> & { paramId: GlutenPatchKey };

export type ParameterEntry = {
    deviceId: string;
    paramId: GlutenPatchKey;
    generation: number;
    nextSequence: number;
    moves: ParameterMove[];
    directHolders: Map<number, number>;
    lastReplayRevision: number | undefined;
};

export type TrackedTruth = { owner: GlutenPreviewOwner; paramId: GlutenPatchKey; encoded: number | undefined };

export type GestureSource = { deviceId: string; paramId: GlutenPatchKey; sequence: number; owner: GlutenPreviewOwner };

export type GestureTarget = { owner: GlutenPreviewOwner; paramId: GlutenPatchKey };

export type ScheduledMove = ParameterMove & { paramId: GlutenPatchKey; engine: number };

export type PendingSettlement = { deviceId: string; settle: () => void };
