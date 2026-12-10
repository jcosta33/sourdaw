/**
 * Take the strip reports of a topology batch as the whole record of what the
 * engine's chains hold (#3575).
 *
 * A topology batch tears every strip down inside its own fence and builds the
 * graph again, so a strip absent from its reports is a strip the engine no
 * longer has. Merging those reports would leave the record naming strips
 * nothing can address.
 *
 * The change is announced once, with the new record in place. A reader of the
 * carried devices must never see the record empty between the old chains and
 * the new ones: the live input releases a hosted instrument's held pedal and
 * wheel the moment the record stops carrying it (#7685), and a replace that
 * carries the same device again would cut the player's sustain mid-hold.
 *
 * The pedals those brand-new bodies come up without are not spent here. They
 * ride the topology batch itself, behind the commands that build the bodies
 * they address (`latchedPedalCommands.ts`): a pedal sent after the batch waits
 * on the session queue behind the task that installed the session, so the
 * engine renders at least one bridge round trip with the foot lifted — long
 * enough to strike a clip note with the hammers at full travel under a held una
 * corda, and to miss a sostenuto edge entirely.
 */

import { type AudioGraphStripReport } from '../../models/AudioGraphBackend';

import { announceNativeCarriedChainChange } from './announceNativeCarriedChainChange';
import { foldNativeChainReports } from './foldNativeChainReports';
import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';

export function replaceNativeChains(reports: readonly AudioGraphStripReport[]): void {
    const next = foldNativeChainReports(
        { nativeChainByStripId: new Map(), grandBoulePreviewTargetsByStripId: new Map() },
        reports
    );
    nativeLiveGraphSession.nativeChainByStripId = next.nativeChainByStripId;
    nativeLiveGraphSession.grandBoulePreviewTargetsByStripId = next.grandBoulePreviewTargetsByStripId;
    announceNativeCarriedChainChange();
}
