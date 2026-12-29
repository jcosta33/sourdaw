/** Latest expression on each MPE member channel, including messages before note-on. */
type MemberExpression = {
    pressure?: number;
    slide?: number;
    pitchBend?: number;
};

export const memberExpressionState = new Map<number, MemberExpression>();

/** Public input received so far, independent of delayed live dispatch. */
export const admittedMemberExpressionState = new Map<number, MemberExpression>();

export function admitMemberOnsetExpression(channel: number, change: MemberExpression): void {
    admittedMemberExpressionState.set(channel, { ...admittedMemberExpressionState.get(channel), ...change });
}

export function setMemberExpression(channel: number, change: MemberExpression): void {
    memberExpressionState.set(channel, { ...memberExpressionState.get(channel), ...change });
}
