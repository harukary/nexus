--------------------------- MODULE ListenerOwnership ---------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Fault
Processes == {"a","b"}
Work == {"startupHeartbeat","taskPoll","cronClaim"}
Phases == {"new","bound","recovered","starting","ready","draining","closed","failed","crashed"}
VARIABLES owner, phase, pending, recovered, cronStarted, badRecovery, badRearm
vars == <<owner,phase,pending,recovered,cronStarted,badRecovery,badRearm>>

Init ==
    /\ owner = "none"
    /\ phase = [p \in Processes |-> "new"]
    /\ pending = [p \in Processes |-> {}]
    /\ recovered = {} /\ cronStarted = {}
    /\ badRecovery = FALSE /\ badRearm = FALSE

Bind(p) ==
    /\ phase[p] = "new" /\ owner = "none"
    /\ owner' = p /\ phase' = [phase EXCEPT ![p] = "bound"]
    /\ UNCHANGED <<pending,recovered,cronStarted,badRecovery,badRearm>>

BindFailed(p) ==
    /\ phase[p] = "new" /\ owner # "none"
    /\ phase' = [phase EXCEPT ![p] = "failed"]
    /\ UNCHANGED <<owner,pending,recovered,cronStarted,badRecovery,badRearm>>

\* Ownership recovery is performed after successful listener bind. A failed
\* competing bootstrap must not recover another process's reservations.
Recover(p) ==
    /\ p \notin recovered
    /\ (phase[p] = "bound" /\ owner = p) \/
       (Fault = "recoverWithoutBind" /\ phase[p] = "failed")
    /\ recovered' = recovered \cup {p}
    /\ phase' = IF owner = p THEN [phase EXCEPT ![p] = "recovered"] ELSE phase
    /\ badRecovery' = (badRecovery \/ owner # p)
    /\ UNCHANGED <<owner,pending,cronStarted,badRearm>>

\* HostRuntime.activate: synchronous recovery, queue start and accepting
\* flag precede an asynchronous startup heartbeat. Cron is still stopped.
Activate(p) ==
    /\ owner = p /\ phase[p] = "recovered"
    /\ phase' = [phase EXCEPT ![p] = "starting"]
    /\ pending' = [pending EXCEPT ![p] = {"startupHeartbeat","taskPoll"}]
    /\ UNCHANGED <<owner,recovered,cronStarted,badRecovery,badRearm>>

HeartbeatDone(p) ==
    /\ phase[p] \in {"starting","draining"} /\ "startupHeartbeat" \in pending[p]
    /\ pending' = [pending EXCEPT ![p] = @ \ {"startupHeartbeat"}]
    /\ phase' = IF phase[p] = "starting" THEN [phase EXCEPT ![p] = "ready"] ELSE phase
    /\ cronStarted' = IF phase[p] = "starting" \/ Fault = "rearmAfterStop"
                      THEN cronStarted \cup {p} ELSE cronStarted
    /\ badRearm' = (badRearm \/ (phase[p] = "draining" /\ Fault = "rearmAfterStop"))
    /\ UNCHANGED <<owner,recovered,badRecovery>>

StartWork(p,w) ==
    /\ owner = p
    /\ w \notin pending[p]
    /\ IF w = "cronClaim"
       THEN phase[p] = "ready" /\ p \in cronStarted
       ELSE w = "taskPoll" /\ phase[p] \in {"starting","ready"}
    /\ pending' = [pending EXCEPT ![p] = @ \cup {w}]
    /\ UNCHANGED <<owner,phase,recovered,cronStarted,badRecovery,badRearm>>

CompleteWork(p,w) ==
    /\ w \in pending[p] /\ w # "startupHeartbeat"
    /\ pending' = [pending EXCEPT ![p] = @ \ {w}]
    /\ UNCHANGED <<owner,phase,recovered,cronStarted,badRecovery,badRearm>>

Stop(p) ==
    /\ owner = p /\ phase[p] \in {"bound","recovered","starting","ready"}
    /\ phase' = [phase EXCEPT ![p] = "draining"]
    /\ cronStarted' = cronStarted \ {p}
    /\ UNCHANGED <<owner,pending,recovered,badRecovery,badRearm>>

\* All host-owned in-flight participants drain before normal port handoff.
\* An explicit process exit at the shutdown deadline is Crash, not Release.
Release(p) ==
    /\ owner = p /\ phase[p] = "draining"
    /\ pending[p] = {} \/ Fault = "releaseEarly"
    /\ phase' = [phase EXCEPT ![p] = "closed"]
    /\ owner' = "none"
    /\ UNCHANGED <<pending,recovered,cronStarted,badRecovery,badRearm>>

Crash(p) ==
    /\ owner = p /\ phase[p] \in {"bound","recovered","starting","ready","draining"}
    /\ owner' = "none"
    /\ phase' = [phase EXCEPT ![p] = "crashed"]
    /\ pending' = [pending EXCEPT ![p] = {}]
    /\ cronStarted' = cronStarted \ {p}
    /\ UNCHANGED <<recovered,badRecovery,badRearm>>

Next == \E p \in Processes:
    Bind(p) \/ BindFailed(p) \/ Recover(p) \/ Activate(p) \/ HeartbeatDone(p)
    \/ Stop(p) \/ Release(p) \/ Crash(p)
    \/ (\E w \in Work: StartWork(p,w) \/ CompleteWork(p,w))

Spec == Init /\ [][Next]_vars
TypeOK ==
    /\ owner \in Processes \cup {"none"}
    /\ phase \in [Processes -> Phases] /\ pending \in [Processes -> SUBSET Work]
    /\ recovered \subseteq Processes /\ cronStarted \subseteq Processes
    /\ badRecovery \in BOOLEAN /\ badRearm \in BOOLEAN

OnlyBoundOwnerRecovers == ~badRecovery
AdmissionOwned == \A p \in Processes:
    phase[p] \in {"starting","ready"} => owner = p /\ p \in recovered
GracefulHandoffDrained == \A p \in Processes: phase[p] = "closed" => pending[p] = {}
NoLateSchedulerStart == ~badRearm /\ \A p \in cronStarted: phase[p] = "ready"
SingleListener == Cardinality({p \in Processes: phase[p] \in {"bound","recovered","starting","ready","draining"}}) <= 1

=============================================================================
