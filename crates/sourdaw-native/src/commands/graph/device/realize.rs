use super::super::mapping::finite;
use super::super::registry::{DeviceOrigin, GraphRegistry};
use super::super::wire::DevicePayload;
use super::body::{build_builtin_core, builtin_device_type, native_body};
use super::chain::{builtin_chain_kind, charge_chain_slot};
use super::hosted::{AttachedCrumbs, CRUMBS_DEVICE_TYPE};
use super::params::{bacteria_mod_assignment_route_refusal, MAX_BACTERIA_MOD_ASSIGNMENTS};
use crate::commands::graph_refusals::GraphRefusal;
use crate::commands::levain::LevainBankStore;
use daw_engine::midi::note_store::MidiNoteStore;
use daw_engine::scheduler::{
    BuiltinEffectType, FermenterTelemetry, GraphCommand, ScoringTelemetry,
};
use daw_engine::timeline::DeviceKind;
use std::sync::Arc;

pub(in crate::commands::graph) fn map_device(
    device: &DevicePayload,
    registry: &mut GraphRegistry,
    contributes_audio: bool,
    env: MapEnv<'_>,
) -> Result<Option<MappedDevice>, GraphRefusal> {
    let MapEnv {
        sample_rate,
        hosted,
        attached_crumbs,
        levain_banks,
        ops,
    } = env;
    if registry.devices.contains_key(&device.id) {
        return Err(GraphRefusal::DeviceAlreadyInChain {
            device_id: device.id.clone(),
        });
    }

    // A modulation-assignment table only ever means something to a plain
    // built-in bacteria device: every other device has no engine vocabulary
    // to apply it against, whether it is hosted, a spliced Crumbs sampler, or
    // a built-in of some other type. Checked here, ahead of every arm below
    // that can return `Ok` on its own, so none of them admits the device with
    // the field silently dropped — a producer that names one on a device it
    // does not belong to has authored a batch this mapper cannot honestly
    // build rather than one it should silently drop the field from. Refused
    // unconditionally, the same as the bacteria-only row checks below:
    // `modAssignments` on the wrong device is an authoring error the batch
    // cannot honestly build, not a body a silent strip merely lacks, so
    // `contributes_audio` plays no part in it.
    if device.mod_assignments.is_some() {
        let is_plain_builtin_bacteria = device.external_instance_id.is_none()
            && device.external_plugin_id.is_none()
            && builtin_device_type(&device.device_type) == Some(BuiltinEffectType::Bacteria);
        if !is_plain_builtin_bacteria {
            return Err(GraphRefusal::ModAssignmentsNotBacteria {
                device_id: device.id.clone(),
                device_type: device.device_type.clone(),
            });
        }
    }

    if let Some(instance_id) = device.external_instance_id.as_deref() {
        let Some(super::super::EngineOwnedDevice {
            engine_plugin_id: effect_id,
            chain_kind,
        }) = hosted.bind(&device.id, instance_id, contributes_audio)?
        else {
            return Ok(None);
        };
        // The scheduler owns one placement per native effect. Reject aliases
        // at each splice so removing the first claimant later in this batch
        // cannot leave a registry row the audio graph refused to install.
        if registry.devices.values().any(|placed| {
            placed.origin == DeviceOrigin::Hosted && placed.native_effect_id == effect_id
        }) {
            return Err(GraphRefusal::HostedInstanceAlreadyInChain {
                instance_id: instance_id.to_owned(),
            });
        }
        charge_chain_slot(registry, &device.id)?;
        if device.bypassed {
            ops.push(GraphCommand::SetBypass(effect_id, true));
        }
        return Ok(Some(MappedDevice {
            effect_id,
            origin: DeviceOrigin::Hosted,
            chain_kind,
            scoring_telemetry: None,
            fermenter_telemetry: None,
        }));
    }

    // Crumbs is spliced, never built. `commands::crumbs` owns one engine
    // instance per device — created by the panel under the device's own id and
    // registered detached — so the chain borrows that instance exactly as it
    // borrows a hosted plugin, under the same engine-owned ownership: it is
    // released from a chain rather than retired, its parameters travel on
    // `set_crumbs_param` rather than through the engine's built-in vocabulary,
    // and its note store came with `AddHostedPlugin`.
    //
    // A device carrying external ids is not this one whichever type it names:
    // those belong to the plugin host, and the arm above has already answered
    // an `externalInstanceId`.
    if device.device_type == CRUMBS_DEVICE_TYPE
        && device.external_instance_id.is_none()
        && device.external_plugin_id.is_none()
    {
        let Some(plugin_id) = attached_crumbs.find(&device.id) else {
            if contributes_audio {
                return Err(GraphRefusal::CrumbsNotAttached {
                    device_id: device.id.clone(),
                });
            }
            // The same degradation law every unbindable device takes: a strip
            // built only to keep the routing graph faithful contributes
            // silence, so the device is omitted and its absence is what the
            // strip report says.
            return Ok(None);
        };
        if !contributes_audio {
            // Found, recorded as found, and left off the chain. A strip the
            // renderer kept on Web Audio lists its devices all the same, and
            // splicing the sampler here would sound it in both engines at once
            // — the pad IPC is unconditional and the web twin is ungated for a
            // strip the native side does not carry. The same omission the miss
            // above takes, for the same reason: a strip built only to keep the
            // routing graph faithful contributes silence, so its absence from
            // the report is what the caller reads.
            return Ok(None);
        }
        charge_chain_slot(registry, &device.id)?;
        // Written both ways, unlike a built-in body's. The instance outlives
        // every strip that carries it — the engine slot is the same slot it
        // was, still holding the flag the last splice set — whereas a built-in
        // is constructed fresh by the batch that splices it, where an omitted
        // write honestly means "not bypassed". Rebuilt un-bypassed over a slot
        // the engine still holds bypassed, a splice that wrote nothing would
        // leave the sampler silent with its panel showing it live, and nothing
        // else would correct it: the bypass send is a chain-level write, so a
        // toggle performed while the strip is not carried never reaches the
        // engine at all.
        ops.push(GraphCommand::SetBypass(plugin_id, device.bypassed));
        return Ok(Some(MappedDevice {
            effect_id: plugin_id,
            origin: DeviceOrigin::Crumbs,
            // A sampler sounds material of its own, so the chain sums it in at
            // the device's place rather than running it over the signal: the
            // strip hands it zeroed generator scratch and sums the result
            // (`run_device_chain`, `crates/daw-engine/src/timeline.rs:2954-2982`).
            chain_kind: DeviceKind::Generator,
            scoring_telemetry: None,
            fermenter_telemetry: None,
        }));
    }

    let builtin = match native_body(device) {
        Ok(builtin) => builtin,
        Err(reason) if contributes_audio => return Err(reason),
        // A strip built only to keep the routing graph faithful contributes
        // silence by construction, so a device it cannot build degrades:
        // omitted from the chain, and therefore absent from the strip report —
        // the observation the contract says a caller must read.
        Err(_) => return Ok(None),
    };

    // Only a plain built-in bacteria device reaches here still carrying a
    // modulation-assignment table: every other device type already refused at
    // the top of this function, ahead of every arm that could otherwise
    // return first. What is left to check is each row's own shape — the
    // table's size, whether the row names a route the engine has, and whether
    // its amount is finite.
    if let Some(rows) = device.mod_assignments.as_ref() {
        if rows.len() > MAX_BACTERIA_MOD_ASSIGNMENTS {
            return Err(GraphRefusal::TooManyModAssignments {
                device_id: device.id.clone(),
                rows: rows.len(),
            });
        }
        for row in rows {
            if let Some(reason) =
                bacteria_mod_assignment_route_refusal(row.source_id, row.target_param)
            {
                return Err(GraphRefusal::for_device(&device.id, reason));
            }
            finite(row.amount as f64, "modAssignments amount")
                .map_err(|reason| GraphRefusal::for_device(&device.id, reason))?;
        }
    }

    // The built-in's parameters resolve control-side, through the same single
    // mapping the engine's addressed `SetParam` applies, and before the batch
    // charges a chain slot for the device. A key the body's own vocabulary
    // does not map is answered here rather than counted as an unmapped call on
    // the audio thread after the fact — under the same law as a device with no
    // body at all, because to a strip a device that cannot be built and one
    // that cannot be written are the same missing device.
    //
    // Which side of the ring a patch is applied on is a property of the body,
    // not of whether it sounds notes. A built-in instrument's patch is dozens
    // of the instrument's own parameters per strip, a gluten's is some
    // forty-five and a crust's some thirty — a grinder's own vocabulary is
    // wider still, its neural convolution weights dynamically named, and a
    // bacteria's is its globals plus six bands' worth of band-prefixed names —
    // and the command ring is finite, so all of them are written into the
    // instance on this thread; knead's handful travel as commands behind the
    // registration.
    //
    // For bacteria the thread is not only a budget: one of its names allocates
    // when it lands (`BACTERIA_CONTROL_THREAD_ONLY`,
    // `crates/daw-engine/src/scheduler.rs`), and `BacteriaBody::load_patch`
    // here is the only door that applies it — its audio-thread `set_param`
    // drops it.
    //
    // For proof the record carries something no `SetParam` behind it could
    // stand in for either: the five `chain_order_{n}` keys spelling the module
    // order. `ProofChain` has no `set_param` arm for them at all —
    // `ProofBody::set_param` is what turns them into the chain's own `reorder`
    // — so a saved order reaches the device through this patch or not at all.
    //
    // A dutch-oven's record is the engine selection, the vintage stage, six
    // decay-rate EQ bands and some twenty of the selected engine's own
    // parameters, and it carries one name a panel never shows —
    // `fdn_damping_version`, merged into `parameterValues` at creation from the
    // descriptor's `internalParameterValues` — which decides which damping
    // curve every saved FDN patch opens on.
    let resolved = build_builtin_core(device, builtin, sample_rate, levain_banks);
    let Some((core, param_writes)) = refuse_or_degrade(resolved, contributes_audio)? else {
        return Ok(None);
    };

    charge_chain_slot(registry, &device.id)?;
    let effect_id = registry.allocate_effect_id();
    // Detached, never `AddEffect`: commands cross the ring one at a time, so
    // a callback can drain between this registration and the chain splice
    // that follows it. An effect registered onto the master chain in that
    // window would render one block of the entire mix through a device the
    // batch put on one strip.
    //
    // A built-in that sounds notes is registered holding its note store, built
    // here because the audio thread may not build one — without it the device
    // exists but nothing could ever be scheduled at it.
    let declared_latency = core.declared_latency_frames();
    // A tuner's reading handle, cloned off the core while this thread still
    // holds it: the registration below moves the body onto the ring, and
    // nothing control-side can reach into it afterwards.
    let scoring_telemetry = core.scoring_telemetry();
    let fermenter_telemetry = core.fermenter_telemetry();
    ops.push(GraphCommand::AddDetachedEffect(
        effect_id,
        core,
        builtin.sounds_notes().then(MidiNoteStore::new),
    ));
    // A body that reports its own group delay declares it here, so the graph
    // holds every route meeting this strip back by that figure from the
    // device's first block rather than from whatever the browser's own
    // measurement later reports. It follows the registration because the graph
    // refuses a latency for an id its effect table does not yet hold, and the
    // ring applies commands in the order they are pushed.
    //
    // No dry line goes with it. A dry line is read on the bypassed pass alone
    // (`run_dry_delay`, `crates/daw-engine/src/scheduler.rs`), and that is the
    // pass on which this body declares 0: the pass hands the block on
    // untouched, which is exactly the identity a line aimed at 0 would be. So
    // there is no pass on which a line here could hold anything, and shipping
    // one would only feed a ring the mix never reads.
    //
    // The figure follows the record's bypass, and the declaration still
    // precedes the `SetBypass` below: the graph refuses a latency for an id it
    // does not hold, so registration, declaration, bypass is the only order
    // that lands all three. The figure sent is already the bypassed one, so
    // the bypass that follows finds the graph aimed where it wants it.
    if let Some(reported_latency) = declared_latency {
        ops.push(GraphCommand::SetEffectLatency {
            effect_id,
            latency_frames: if device.bypassed { 0 } else { reported_latency },
            dry_delay: None,
        });
    }
    for (param, value) in param_writes {
        ops.push(GraphCommand::SetParam(effect_id, param, value));
    }
    if device.bypassed {
        ops.push(GraphCommand::SetBypass(effect_id, true));
    }
    Ok(Some(MappedDevice {
        effect_id,
        origin: DeviceOrigin::Builtin(builtin),
        chain_kind: builtin_chain_kind(builtin),
        scoring_telemetry,
        fermenter_telemetry,
    }))
}

/// What one device maps onto natively, and who owns the effect it names.
///
/// Two populations reach a strip chain. A built-in device is *built* here, on
/// the mapping (control) thread, against the stream's `sample_rate`: the audio
/// thread that applies the command installs or retires it and never constructs
/// one (ADR 0020). A hosted plugin the engine already owns is *borrowed*:
/// `load_plugin` registered it and reserved its effect-table slot at that
/// moment, so this maps the device onto that instance's existing engine plugin
/// id and allocates nothing. Everything else in the project's native-DSP
/// vocabulary is a WASM device the web runtime realises, with no `daw-engine`
/// body yet.
///
/// `builtin` names which of the two this is, and is the one fact every later
/// question about the device reads: `None` is the borrowed instance, so it
/// answers ownership; and which of them holds a note store, and which
/// parameter vocabulary a stamp at the device resolves through, follow from
/// the built-in type rather than from a second flag that could disagree with
/// it.
///
/// An engine-owned device carries no `SetParam`: an external plugin's
/// parameters are its own, addressed over the plugin's control path rather than
/// through the engine's fixed built-in vocabulary, so its `parameterValues` are
/// carried by the panel and never validated against a built-in vocabulary here.
///
/// `chain_kind` is what the three `ChainEntry` insert sites splice with: an
/// engine-owned device carries the instance's own scanned category
/// (`PluginRegistryEntry::chain_kind`), and a built-in carries the kind its
/// body is — an instrument is a `Generator`, whose output the chain sums in,
/// and everything else an `Effect` that processes the signal in place.
///
/// `scoring_telemetry` and `fermenter_telemetry` are a Tuner body's reading
/// handle and a Fermenter body's meter handle, carried out to the registry
/// entry because the core they were cloned from is moved onto the command ring
/// in this same function. Every other device carries `None`.
#[derive(Clone, Debug)]
pub(in crate::commands::graph) struct MappedDevice {
    pub(in crate::commands::graph) effect_id: usize,
    pub(in crate::commands::graph) origin: DeviceOrigin,
    pub(in crate::commands::graph) chain_kind: DeviceKind,
    pub(in crate::commands::graph) scoring_telemetry: Option<Arc<ScoringTelemetry>>,
    pub(in crate::commands::graph) fermenter_telemetry: Option<Arc<FermenterTelemetry>>,
}

/// What mapping a device reads from the batch around it and what it extends:
/// the stream's rate, the ids the engine already owns, the Crumbs and Levain
/// banks the batch attaches, and the ops the batch is building.
pub(in crate::commands::graph) struct MapEnv<'a> {
    pub(in crate::commands::graph) sample_rate: f32,
    pub(in crate::commands::graph) hosted: &'a mut super::super::HostedInstances,
    pub(in crate::commands::graph) attached_crumbs: &'a mut AttachedCrumbs,
    pub(in crate::commands::graph) levain_banks: &'a mut LevainBankStore,
    pub(in crate::commands::graph) ops: &'a mut Vec<GraphCommand>,
}

/// A device the mapper could not resolve, answered under the one law
/// [`native_body`] already sets: refused by name where the strip
/// contributes audio, and omitted where it contributes silence by
/// construction.
///
/// A strip that contributes audio is one the mix is short of if a device goes
/// missing from it, so the batch refuses whole. A strip built only to keep the
/// routing graph faithful contributes nothing to hear, so the device is left
/// out and its absence is what the strip report says.
pub(in crate::commands::graph) fn refuse_or_degrade<T>(
    resolved: Result<T, GraphRefusal>,
    contributes_audio: bool,
) -> Result<Option<T>, GraphRefusal> {
    match resolved {
        Ok(resolved) => Ok(Some(resolved)),
        Err(reason) if contributes_audio => Err(reason),
        Err(_) => Ok(None),
    }
}
