import { MPE_FIRST_MEMBER_CHANNEL } from '../../models/MidiControllerState';
import { getMpeEnabled } from '../../repositories/webMidi/getMpeEnabled';
import { memberExpressionState } from '../../repositories/webMidi/memberExpressionState';

import { resolveBendRangeSemitones } from './resolveBendRangeSemitones';

function readAppliedMemberExpression(channel: number): ReturnType<typeof memberExpressionState.get> {
    return memberExpressionState.get(channel);
}

/** Member state at key strike, before a queued gesture can advance it. */
export function captureRecordingMemberExpression(
    channel: number,
    readMemberExpression: typeof readAppliedMemberExpression = readAppliedMemberExpression
):
    | {
          pressure?: number;
          slide?: number;
          pitchBend?: number;
          pitchBendRangeSemitones?: number;
      }
    | undefined {
    if (!getMpeEnabled() || channel < MPE_FIRST_MEMBER_CHANNEL) {
        return undefined;
    }
    const member = readMemberExpression(channel);
    if (!member) {
        return undefined;
    }
    const captured: NonNullable<ReturnType<typeof captureRecordingMemberExpression>> = {};
    if (member.pressure !== undefined) {
        captured.pressure = member.pressure;
    }
    if (member.slide !== undefined) {
        captured.slide = member.slide;
    }
    if (member.pitchBend !== undefined && member.pitchBend !== 0) {
        captured.pitchBend = member.pitchBend;
        captured.pitchBendRangeSemitones = resolveBendRangeSemitones({ channel, mpeEnabled: true });
    }
    if (captured.pressure === undefined && captured.slide === undefined && captured.pitchBend === undefined) {
        return undefined;
    }
    return captured;
}
