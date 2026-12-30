//! Control-side admission and observation of one callback-owned editor touch.

use super::graph_refusals::GraphRefusal;
use daw_engine::hosted_touch::{
    TouchIdentity, TouchOperation, TouchOwnership, TouchReceipt, TouchRequest,
};
use daw_engine::scheduler::GraphCommand;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::Duration;

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HostedTouchPayload {
    pub instance_id: String,
    pub generation: u64,
    pub gesture: u64,
    #[serde(flatten)]
    operation: HostedTouchOperation,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "operation", rename_all = "kebab-case")]
enum HostedTouchOperation {
    Acquire { value: f64 },
    Write { value: f64 },
    Release,
}

impl HostedTouchPayload {
    fn operation(&self) -> &'static str {
        match self.operation {
            HostedTouchOperation::Acquire { .. } => "acquire",
            HostedTouchOperation::Write { .. } => "write",
            HostedTouchOperation::Release => "release",
        }
    }

    pub(super) fn is_release(&self) -> bool {
        matches!(self.operation, HostedTouchOperation::Release)
    }

    pub(super) fn command(
        &self,
        effect_id: usize,
        parameter_id: u32,
    ) -> Result<GraphCommand, GraphRefusal> {
        if self.generation == 0
            || self.gesture == 0
            || self.generation > 9_007_199_254_740_991
            || self.gesture > 9_007_199_254_740_991
        {
            return Err(GraphRefusal::HostedTouchUnavailable(
                "Invalid hosted gesture identity",
            ));
        }
        let (operation, value) = match self.operation {
            HostedTouchOperation::Acquire { value } => (TouchOperation::Acquire, value),
            HostedTouchOperation::Write { value } => (TouchOperation::Write, value),
            HostedTouchOperation::Release => (TouchOperation::Release, 0.0),
        };
        if !value.is_finite() || !(0.0..=1.0).contains(&value) {
            return Err(GraphRefusal::HostedTouchUnavailable(
                "Hosted editor value is not normalized",
            ));
        }
        Ok(GraphCommand::HostedParameterTouch {
            effect_id,
            request: TouchRequest {
                identity: TouchIdentity {
                    generation: self.generation,
                    gesture: self.gesture,
                },
                parameter_id,
                operation,
                value,
            },
            receipt: Arc::new(TouchReceipt::default()),
        })
    }
}

#[derive(Clone, Debug)]
pub(super) struct PendingHostedTouch {
    payload: HostedTouchPayload,
    pub effect_id: usize,
    pub parameter_id: u32,
    pub admitted_batch: u64,
    pub engine_incarnation: String,
    pub receipt: Arc<TouchReceipt>,
}

pub(super) fn collect_receipts<'a>(
    payloads: impl Iterator<Item = &'a HostedTouchPayload>,
    ops: &[GraphCommand],
    admitted_batch: u64,
    engine_incarnation: Option<&str>,
) -> Result<Vec<PendingHostedTouch>, GraphRefusal> {
    let mut payloads = payloads.peekable();
    if payloads.peek().is_none() {
        return Ok(Vec::new());
    }
    let engine_incarnation = engine_incarnation.ok_or(GraphRefusal::HostedTouchUnavailable(
        "No live engine incarnation",
    ))?;
    let receipts = ops.iter().filter_map(|op| match op {
        GraphCommand::HostedParameterTouch {
            effect_id,
            request,
            receipt,
        } => Some((*effect_id, request.parameter_id, receipt)),
        _ => None,
    });
    Ok(payloads
        .zip(receipts)
        .map(
            |(payload, (effect_id, parameter_id, receipt))| PendingHostedTouch {
                payload: payload.clone(),
                effect_id,
                parameter_id,
                admitted_batch,
                engine_incarnation: engine_incarnation.to_string(),
                receipt: Arc::clone(receipt),
            },
        )
        .collect())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HostedTouchReply {
    instance_id: String,
    generation: u64,
    gesture: u64,
    operation: &'static str,
    #[serde(flatten)]
    outcome: HostedTouchOutcome,
}

#[derive(Debug, Serialize)]
#[serde(tag = "disposition", rename_all = "snake_case")]
enum HostedTouchOutcome {
    #[serde(rename_all = "camelCase")]
    Applied {
        frame: u64,
        loop_wraps: u64,
        beat: f64,
        sample_rate: f32,
    },
    Refused {
        reason: &'static str,
        ownership: &'static str,
    },
    Unobserved {
        reason: &'static str,
    },
}

impl PendingHostedTouch {
    pub fn clears_queue(&self) -> bool {
        !matches!(self.payload.operation, HostedTouchOperation::Write { .. })
    }
}

pub(super) fn fence_incarnation(
    replies: &mut [HostedTouchReply],
    expected: Option<&str>,
    current: Option<&str>,
) -> bool {
    if expected.is_some() && expected == current {
        return true;
    }
    for reply in replies {
        reply.outcome = HostedTouchOutcome::Unobserved {
            reason: "The native handle was replaced before its callback receipt returned",
        };
    }
    false
}

pub(super) async fn observe_receipts(pending: Vec<PendingHostedTouch>) -> Vec<HostedTouchReply> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    let mut replies = Vec::with_capacity(pending.len());
    for pending in pending {
        let result = loop {
            if let Some(result) = pending.receipt.read() {
                break Some(result);
            }
            if tokio::time::Instant::now() >= deadline {
                break None;
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        };
        let outcome = match result {
            None => HostedTouchOutcome::Unobserved {
                reason: "The native callback has not observed this gesture",
            },
            Some(result) => match result.refusal {
                None => HostedTouchOutcome::Applied {
                    frame: result.placement.frame,
                    loop_wraps: result.placement.loop_wraps,
                    beat: result.placement.beat,
                    sample_rate: result.placement.sample_rate,
                },
                Some(reason) => HostedTouchOutcome::Refused {
                    reason: reason.reason(),
                    ownership: match result.ownership {
                        TouchOwnership::None => "none",
                        TouchOwnership::Matching => "matching",
                        TouchOwnership::Different => "different",
                    },
                },
            },
        };
        replies.push(HostedTouchReply {
            instance_id: pending.payload.instance_id.clone(),
            generation: pending.payload.generation,
            gesture: pending.payload.gesture,
            operation: pending.payload.operation(),
            outcome,
        });
    }
    replies
}
