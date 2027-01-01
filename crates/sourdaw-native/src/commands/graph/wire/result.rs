use crate::commands::hosted_parameter_touch::HostedTouchReply;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GrinderModelReceipt {
    pub track_id: String,
    pub device_id: String,
    pub engine_id: String,
    pub target_generation: String,
    pub request_id: String,
    pub content_hash: String,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StripReportPayload {
    pub kind: &'static str,
    pub id: String,
    pub device_ids: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub grand_boule_preview_targets: Vec<GrandBoulePreviewTargetPayload>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrandBoulePreviewTargetPayload {
    pub(in crate::commands::graph) device_id: String,
    pub(in crate::commands::graph) generation: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphApplyResultPayload {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub graph_capabilities: Option<GraphCapabilitiesPayload>,
    pub acceptance: &'static str,
    pub application: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compensation: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub correlation: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_revision: Option<u64>,
    /// The fence number the engine's `batches_applied` reaches once this batch
    /// has drained — present only when a batch actually reached the live
    /// engine's ring. A caller holds it against
    /// `EngineTransportPosition::batchesApplied` to tell a transport reading
    /// taken after this batch from one taken before it, which no position or
    /// wrap count can say: `apply` resolves when the batch is fenced, not when
    /// it is drained.
    ///
    /// Absent for a mapping (no runtime, so no fence), for a refusal (nothing
    /// was pushed) and for a partial push (the fence stalls the drain, so the
    /// count never reaches it) — a number in any of those cases would promise
    /// a drain that is not coming.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub admitted_batch: Option<u64>,
    /// Lossless identity of the live engine whose ring admitted this fence.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub engine_incarnation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub engine_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grinder_models: Option<Vec<GrinderModelReceipt>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) hosted_parameter_touches: Option<Vec<HostedTouchReply>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reports: Option<Vec<StripReportPayload>>,
    /// Instances that were loaded before any engine was running and that this
    /// batch took over — see
    /// [`crate::commands::plugins::attach_dormant_plugins`].
    ///
    /// Present on an applied batch and empty when it attached nothing. Absent
    /// everywhere else, and that absence is a rule about when the attach runs,
    /// not just about what is serialized: the attach happens only once the
    /// batch is fenced and `applied` is the answer, so no other outcome ever has
    /// an instance to report. A rejected batch leaves every dormant instance
    /// dormant, which is what lets the next batch report it.
    ///
    /// The caller needs it because nothing else tells it a plugin it loaded into
    /// silence is now processing audio — its own load reported no engine plugin
    /// id at all, and there is no later event.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attached_plugins: Option<Vec<AttachedPluginPayload>>,
    /// The Crumbs instances the engine holds that this batch named: the ones
    /// this call's own attach pass took over
    /// ([`crate::commands::crumbs::attach_dormant_crumbs`]) and the ones its
    /// mapping found already attached, deduplicated.
    ///
    /// Unlike `attachedPlugins`, this is a fact about the *call*, not about the
    /// batch, and the presence rule follows the attach pass rather than the
    /// outcome: present on every payload a call produces after that pass has
    /// run — applied, `rejected` or `needs-reconcile` — and empty when the pass
    /// took nothing and the mapping named nothing. Absent when the call
    /// answered before the pass could run (the admission refusals) and on a
    /// mapping, which has no engine to attach to.
    ///
    /// Two reasons it reads that way. The attach precedes `map_batch` for the
    /// same-batch binding, so an instance is already engine-owned and out of
    /// the dormant set by the time a mapping or push refusal is decided: a
    /// `rejected` payload silent about it would strand the caller forever —
    /// `create_crumbs` already answered `attached: false`, no later batch
    /// attaches an instance that is no longer dormant, and there is no event.
    /// And a caller that empties its mirror without releasing the engine — the
    /// graph repair does exactly that — has no attach left to hear about:
    /// every slot is already `Attached`, so only what the rebuild *found* can
    /// refill the mirror.
    ///
    /// Reported separately from `attachedPlugins` because the two name
    /// different populations — a hosted plugin's instance id and a Crumbs
    /// device's own id — and a caller acts on them differently.
    ///
    /// The caller needs it because nothing else says which instances the
    /// engine is holding: `create_crumbs` answered `attached: false` for one
    /// loaded before the engine ran, a repair empties the mirror without
    /// releasing the engine, and no event follows either. A caller mirrors it
    /// on every variant that carries it, refusal included.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attached_crumbs: Option<Vec<AttachedCrumbsPayload>>,
    /// The effective loop state after the last `set-transport-maps` in this
    /// batch (mirrors `TransportMapsApplied::loop_enabled`). Absent when the
    /// batch carried no `set-transport-maps`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub loop_enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub authored_loop_frames_match: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase_fallback: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase_fallback_fence: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase_continuity_qualified: Option<bool>,
}

/// One instance an engine start took over, as the caller reads it.
///
/// The instance id is the whole payload. The engine's own plugin id is
/// deliberately not here: it names a slot in the scheduler, and no caller
/// outside this crate addresses one. A hosted plugin runs inline on the engine
/// clock, so it adds no round trip of its own to the device's latency and the
/// caller has nothing to compensate beyond the plugin's own declaration.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachedPluginPayload {
    pub instance_id: String,
}

/// One Crumbs instance the engine holds that a batch named, as the caller
/// reads it.
///
/// The instance id is the whole payload, and it is the device id too: the
/// panel creates a Crumbs runtime under the id of the device it belongs to, so
/// the caller needs nothing else to know which device the engine is holding —
/// whether this batch attached it or found it attached.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachedCrumbsPayload {
    pub instance_id: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphCapabilitiesPayload {
    pub fractional_clip_fade_intervals: bool,
}

impl GraphApplyResultPayload {
    pub(in crate::commands::graph) fn rejected(reason: String) -> Self {
        Self {
            graph_capabilities: None,
            acceptance: "rejected",
            application: "not-applied",
            reason: Some(reason),
            compensation: None,
            correlation: None,
            runtime_revision: None,
            admitted_batch: None,
            engine_incarnation: None,
            engine_id: None,
            grinder_models: None,
            hosted_parameter_touches: None,
            reports: None,
            attached_plugins: None,
            attached_crumbs: None,
            loop_enabled: None,
            authored_loop_frames_match: None,
            phase_fallback: None,
            phase_fallback_fence: None,
            phase_continuity_qualified: None,
        }
    }

    /// Record the crumbs instances this call found the engine holding, on
    /// whatever answer the call went on to give
    /// ([`AttachedCrumbs::named_with`]).
    ///
    /// Every exit past the attach pass calls it, which is what makes the empty
    /// vector meaningful: `[]` says the call looked and named nothing, and an
    /// absent field says it never reached the pass. One writer, so the two
    /// cannot drift apart.
    pub(in crate::commands::graph) fn reporting_attached_crumbs(
        mut self,
        instance_ids: Vec<String>,
    ) -> Self {
        self.attached_crumbs = Some(
            instance_ids
                .into_iter()
                .map(|instance_id| AttachedCrumbsPayload { instance_id })
                .collect(),
        );
        self
    }

    pub(in crate::commands::graph) fn reporting_engine_incarnation(
        mut self,
        incarnation: Option<String>,
    ) -> Self {
        self.engine_incarnation = incarnation;
        self
    }

    pub(in crate::commands::graph) fn applied(
        correlation: Option<Value>,
        runtime_revision: u64,
        admitted_batch: u64,
        reports: Vec<StripReportPayload>,
        attached_plugins: Vec<AttachedPluginPayload>,
    ) -> Self {
        Self {
            graph_capabilities: None,
            acceptance: "accepted",
            application: "applied",
            reason: None,
            compensation: None,
            correlation,
            runtime_revision: Some(runtime_revision),
            admitted_batch: Some(admitted_batch),
            engine_incarnation: None,
            engine_id: None,
            grinder_models: None,
            hosted_parameter_touches: None,
            reports: Some(reports),
            attached_plugins: Some(attached_plugins),
            attached_crumbs: None,
            loop_enabled: None,
            authored_loop_frames_match: None,
            phase_fallback: None,
            phase_fallback_fence: None,
            phase_continuity_qualified: None,
        }
    }

    /// The result of a mapping that applied to no live engine
    /// ([`map_graph_batch`]): accepted and applied — to the carried
    /// registry — with the touched-strip reports, but with no
    /// `runtimeRevision`, because there is no runtime; the TS offline
    /// backend owns its own revision counter and must not adopt one from a
    /// mapping.
    pub(in crate::commands::graph) fn mapped(
        correlation: Option<Value>,
        reports: Vec<StripReportPayload>,
    ) -> Self {
        Self {
            graph_capabilities: None,
            acceptance: "accepted",
            application: "applied",
            reason: None,
            compensation: None,
            correlation,
            runtime_revision: None,
            admitted_batch: None,
            engine_incarnation: None,
            engine_id: None,
            grinder_models: None,
            hosted_parameter_touches: None,
            reports: Some(reports),
            attached_plugins: None,
            attached_crumbs: None,
            loop_enabled: None,
            authored_loop_frames_match: None,
            phase_fallback: None,
            phase_fallback_fence: None,
            phase_continuity_qualified: None,
        }
    }

    pub(in crate::commands::graph) fn needs_reconcile(
        reason: String,
        correlation: Option<Value>,
        runtime_revision: u64,
        reports: Vec<StripReportPayload>,
    ) -> Self {
        Self {
            graph_capabilities: None,
            acceptance: "accepted",
            application: "needs-reconcile",
            reason: Some(reason),
            compensation: Some("not-attempted"),
            correlation,
            runtime_revision: Some(runtime_revision),
            admitted_batch: None,
            engine_incarnation: None,
            engine_id: None,
            grinder_models: None,
            hosted_parameter_touches: None,
            reports: Some(reports),
            attached_plugins: None,
            attached_crumbs: None,
            loop_enabled: None,
            authored_loop_frames_match: None,
            phase_fallback: None,
            phase_fallback_fence: None,
            phase_continuity_qualified: None,
        }
    }
}

// ── The id registry ─────────────────────────────────────────────────────────
