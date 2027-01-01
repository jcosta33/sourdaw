import { type AudioGraphApplyResult, type AudioGraphCommand } from '../../models/AudioGraphBackend';
import { type EngineTransportMaps } from '../../models/EngineTransportPosition';
import { type NativeRecordingGeometry, type NativeRecordingRootWitness } from '../../models/NativeRecordingCapture';

import { type prepareNativeHeldTempoLoopAdmission } from './prepareNativeHeldTempoLoopAdmission';
import { type PreparedNativeLiveClipReplacement } from './prepareNativeLiveClipReplacement';
import { type PreparedNativeLiveMidiRearm } from './prepareNativeLiveMidiRearm';
import { type prepareNativeTempoLoopAdmission } from './prepareNativeTempoLoopAdmission';

export type UpdateNativeLiveGraphSessionTransportMapsInput = Readonly<{
    recordingGeometry?: NativeRecordingGeometry;
    recordingOwner?: NativeRecordingRootWitness;
    preparedAdmission?: () => 'eligible' | 'notApplicable';
    preparedExternalEligibility?: () => boolean;
    transportMaps: EngineTransportMaps;
}>;

export type UpdateNativeLiveGraphSessionTransportMapsResult =
    Readonly<{ outcome: 'updated'; admittedBatch?: number }> | Readonly<{ outcome: 'declined'; reason: string }>;

export type AppliedResult = Extract<AudioGraphApplyResult, { application: 'applied' }>;
export type RefusedResult = Extract<AudioGraphApplyResult, { application: 'not-applied' }>;
export type PhaseAdmission = NonNullable<ReturnType<typeof prepareNativeTempoLoopAdmission>>;
export type HeldAdmission = NonNullable<ReturnType<typeof prepareNativeHeldTempoLoopAdmission>>;
export type HeldWitness = PhaseAdmission | HeldAdmission;

export type LoopPlan = Readonly<{
    clipPlan: PreparedNativeLiveClipReplacement | Readonly<{ kind: 'failed' }>;
    midiPlan: PreparedNativeLiveMidiRearm | null;
    midiPrepFailed: boolean;
}>;

export type LoopAttempt = Readonly<{
    commands: readonly AudioGraphCommand[];
    withClips: boolean;
    withMidi: boolean;
}>;

export type AttemptOutcome =
    | Readonly<{
          kind: 'applied';
          result: AppliedResult;
          withClips: boolean;
          withMidi: boolean;
          clipRefusalReason: string | null;
          midiRefusalReason: string | null;
          phase: PhaseAdmission | null;
          held: HeldAdmission | null;
      }>
    | Readonly<{ kind: 'declined'; reason: string }>;
