import { memberExpressionGeneration } from './memberExpressionGeneration';
import { admittedMemberExpressionState, memberExpressionState } from './memberExpressionState';
import { pendingMemberAdmission } from './pendingMemberAdmission';

export function resetMemberExpressionState(): void {
    memberExpressionGeneration.current += 1;
    memberExpressionState.clear();
    admittedMemberExpressionState.clear();
    pendingMemberAdmission.clear();
}
