/** Latest expression on each MPE member channel, including messages before note-on. */
type MemberExpression = {
    pressure?: number;
    slide?: number;
    pitchBend?: number;
};

export const memberExpressionState = new Map<number, MemberExpression>();

/** Public input received so far, independent of delayed live dispatch. */
type AdmittedMemberExpression = Pick<MemberExpression, 'pitchBend' | 'pressure'>;
const admittedMemberExpressionState = new Map<number, AdmittedMemberExpression>();

// Learn can change while a slide is queued, so its provisional value expires at dispatch.
const pendingMemberSlides = new Map<number, { value: number }>();

function admitPendingMemberSlide(channel: number, value: number): () => void {
    const pending = { value };
    pendingMemberSlides.set(channel, pending);
    return () => {
        if (pendingMemberSlides.get(channel) === pending) {
            pendingMemberSlides.delete(channel);
        }
    };
}

function clearAdmittedMemberExpression(): void {
    admittedMemberExpressionState.clear();
    pendingMemberSlides.clear();
}

function readAdmittedMemberExpression(channel: number): MemberExpression | undefined {
    const admitted = admittedMemberExpressionState.get(channel);
    const slide = pendingMemberSlides.get(channel)?.value ?? memberExpressionState.get(channel)?.slide;
    if (slide === undefined) {
        return admitted;
    }
    return { ...admitted, slide };
}

function admitMemberOnsetExpression(channel: number, change: AdmittedMemberExpression): void {
    admittedMemberExpressionState.set(channel, { ...admittedMemberExpressionState.get(channel), ...change });
}

export const admittedMemberExpression = {
    admit: admitMemberOnsetExpression,
    read: readAdmittedMemberExpression,
    clear: clearAdmittedMemberExpression,
    admitPendingSlide: admitPendingMemberSlide,
};

export function setMemberExpression(channel: number, change: MemberExpression): void {
    memberExpressionState.set(channel, { ...memberExpressionState.get(channel), ...change });
}
