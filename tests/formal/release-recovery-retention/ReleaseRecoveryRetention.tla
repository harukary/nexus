--------------------- MODULE ReleaseRecoveryRetention ---------------------
EXTENDS Naturals, FiniteSets
CONSTANT Fault
Roots == {"older","previous","candidate","unknown"}
VARIABLES phase,current,previous,retired,used,removed,epoch,observed,observedEpoch,
          liveOwner,compatible,badRecovery,badPrune
vars == <<phase,current,previous,retired,used,removed,epoch,observed,observedEpoch,
          liveOwner,compatible,badRecovery,badPrune>>

Init ==
    /\ phase \in {"ready","recovery_required"}
    /\ current = "candidate" /\ previous = "previous" /\ retired = {"older"}
    /\ used \in SUBSET Roots /\ removed = {}
    /\ epoch = 0 /\ observed = "none" /\ observedEpoch = 0
    /\ liveOwner \in BOOLEAN /\ compatible \in BOOLEAN
    /\ badRecovery = FALSE /\ badPrune = FALSE

Recover(action) ==
    /\ phase = "recovery_required"
    /\ (~liveOwner \/ Fault = "ignoreOwner")
    /\ (action = "retry" \/ compatible \/ Fault = "ignoreSchema")
    /\ phase' = "selected" /\ epoch' = epoch + 1
    /\ current' = IF action = "rollback" THEN previous ELSE current
    /\ previous' = IF action = "rollback" THEN "older" ELSE previous
    /\ retired' = IF action = "rollback" THEN {current} ELSE retired
    /\ badRecovery' = (badRecovery \/ liveOwner \/ (action = "rollback" /\ ~compatible))
    /\ UNCHANGED <<used,removed,observed,observedEpoch,liveOwner,compatible,badPrune>>
Confirm ==
    /\ phase = "selected" /\ phase' = "ready"
    /\ UNCHANGED <<current,previous,retired,used,removed,epoch,observed,observedEpoch,
                   liveOwner,compatible,badRecovery,badPrune>>

\* A subsequent successful selection can reselect an older retained root.
\* A cleanup observation made before that change must not authorize deletion.
Reselect ==
    /\ phase = "ready" /\ epoch = 0 /\ "older" \in retired /\ "older" \notin removed
    /\ current' = "older" /\ previous' = current /\ retired' = {previous}
    /\ epoch' = 1
    /\ UNCHANGED <<phase,used,removed,observed,observedEpoch,liveOwner,compatible,badRecovery,badPrune>>
ReleaseReference(r) ==
    /\ r \in used /\ used' = used \ {r}
    /\ UNCHANGED <<phase,current,previous,retired,removed,epoch,observed,observedEpoch,
                   liveOwner,compatible,badRecovery,badPrune>>
Observe(r) ==
    /\ phase = "ready" /\ observed = "none"
    /\ r \in retired /\ r \notin {current,previous} /\ r \notin removed
    /\ (r \notin used \/ Fault = "ignoreUse")
    /\ observed' = r /\ observedEpoch' = epoch
    /\ UNCHANGED <<phase,current,previous,retired,used,removed,epoch,liveOwner,compatible,badRecovery,badPrune>>
CanPrune ==
    /\ phase = "ready" /\ observedEpoch = epoch
    /\ observed \in retired /\ observed \notin {current,previous}
    /\ observed \notin used
Prune ==
    /\ observed \in Roots /\ observed \notin removed
    /\ (CanPrune \/ Fault = "ignoreRecheck" \/ Fault = "ignoreUse")
    /\ removed' = removed \cup {observed}
    /\ retired' = retired \ {observed}
    /\ badPrune' = (badPrune \/ ~CanPrune)
    /\ observed' = "none"
    /\ UNCHANGED <<phase,current,previous,used,epoch,observedEpoch,liveOwner,compatible,badRecovery>>

Next == Recover("retry") \/ Recover("rollback") \/ Confirm \/ Reselect \/ Prune
     \/ (\E r \in Roots: ReleaseReference(r) \/ Observe(r))
Spec == Init /\ [][Next]_vars
TypeOK ==
    /\ phase \in {"ready","recovery_required","selected"}
    /\ current \in Roots /\ previous \in Roots
    /\ retired \subseteq Roots /\ used \subseteq Roots /\ removed \subseteq Roots
    /\ epoch \in 0..1 /\ observedEpoch \in 0..1
    /\ observed \in Roots \cup {"none"}
    /\ liveOwner \in BOOLEAN /\ compatible \in BOOLEAN
    /\ badRecovery \in BOOLEAN /\ badPrune \in BOOLEAN
SafeOperatorRecovery == ~badRecovery
SafeReclamation == ~badPrune
ProtectedRootsRemain == removed \cap {current,previous,"unknown"} = {}
=============================================================================
