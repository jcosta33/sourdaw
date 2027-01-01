use super::super::device::{native_grinder_inputs, prepare_native_grinders, NativeGrinderInput};
use super::super::mapping::{result_json, MappedBatch};
use super::super::registry::{GraphRegistry, GrinderModelReceipt};
use super::super::wire::{GraphApplyResultPayload, GraphBatchPayload};
use crate::commands::graph_refusals::GraphRefusal;
use daw_dsp::grinder::nam::native_admission::{NativeNamPlan, NativeNamTransaction};
use serde_json::Value;

/// The native-model request a live batch carries, already bounded and with its
/// transaction and semantic plans prepared.
pub(in crate::commands::graph) struct NativeRequest<'a> {
    pub(in crate::commands::graph) inputs: Vec<NativeGrinderInput<'a>>,
    pub(in crate::commands::graph) transaction: Option<NativeNamTransaction>,
    pub(in crate::commands::graph) plans: Vec<Option<NativeNamPlan>>,
}

/// Validate the batch's native-model payload and prepare its transaction and
/// plans. The refusal is the reason text a rejected result carries.
pub(in crate::commands::graph) fn prepare_request<'a>(
    batch: &'a GraphBatchPayload,
) -> Result<NativeRequest<'a>, String> {
    let native_inputs = match native_grinder_inputs(batch) {
        Ok(inputs) => inputs,
        Err(reason) => return Err(reason.to_string()),
    };
    if !native_inputs.is_empty() && batch.schema_version != 2 {
        return Err("Native NAM payload requires schemaVersion 2".into());
    }
    let transaction = if native_inputs.is_empty() {
        None
    } else {
        let bytes = native_inputs
            .iter()
            .map(|input| input.text.map_or(0, str::len))
            .sum();
        match NativeNamTransaction::begin(bytes, native_inputs.len()) {
            Ok(transaction) => Some(transaction),
            Err(reason) => return Err(reason.to_string()),
        }
    };
    // Bounded semantic preflight precedes every graph/engine critical section
    // and the full NAM parser. Bind the declared rate to the actual handle
    // again after lazy bootstrap, rather than resampling or substituting.
    let mut plans = Vec::with_capacity(native_inputs.len());
    for input in &native_inputs {
        let plan = match input.text {
            None => None,
            Some(text) => match NativeNamPlan::capture_rate(text)
                .and_then(|rate| NativeNamPlan::inspect(text, rate))
            {
                Ok(plan) => Some(plan),
                Err(reason) => return Err(reason.to_string()),
            },
        };
        plans.push(plan);
    }
    Ok(NativeRequest {
        inputs: native_inputs,
        transaction,
        plans,
    })
}

/// Run the native model preparation, answering a refusal as the rejected
/// result the caller returns unchanged.
pub(in crate::commands::graph) fn prepare_models(
    inputs: &[NativeGrinderInput<'_>],
    plans: &[Option<NativeNamPlan>],
    transaction: &NativeNamTransaction,
    mapped: &mut MappedBatch,
    working: &mut GraphRegistry,
    engine_id: u64,
    sample_rate: f32,
) -> Result<Vec<GrinderModelReceipt>, Result<Value, GraphRefusal>> {
    match prepare_native_grinders(
        inputs,
        plans,
        transaction,
        mapped,
        working,
        engine_id,
        sample_rate,
    ) {
        Ok(receipts) => Ok(receipts),
        Err(reason) => Err(result_json(&GraphApplyResultPayload::rejected(
            reason.to_string(),
        ))),
    }
}
