---------------------------- MODULE ThreadExecution ----------------------------
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANT UnsafeReplay
Q == {"q1", "q2"}
Manual == "manual"
Requests == Q \cup {Manual}
None == "none"
ActiveStates == {"queued", "dispatching", "failed", "uncertain"}

VARIABLES closed, order, qstate, receipt, effects,
          owner, phase, active, paused, maintenance
vars == <<closed, order, qstate, receipt, effects,
          owner, phase, active, paused, maintenance>>

OpenQueue == SelectSeq(order, LAMBDA i: qstate[i] \in ActiveStates)
First == IF Len(OpenQueue) = 0 THEN None ELSE Head(OpenQueue)
RecoveryRequired == \E i \in Requests:
    receipt[i] = "uncertain"
HasReservation == \E i \in Requests: receipt[i] = "reserved"

Init ==
    /\ closed = FALSE
    /\ order = <<"q1", "q2">>
    /\ qstate = [i \in Q |-> "queued"]
    /\ receipt = [i \in Requests |-> "none"]
    /\ effects = [i \in Requests |-> 0]
    /\ owner = None /\ phase = "idle" /\ active = None
    /\ paused = FALSE /\ maintenance = FALSE

ManualReserve ==
    /\ receipt[Manual] = "none" /\ effects[Manual] = 0
    /\ ~maintenance /\ ~closed
    /\ receipt' = [receipt EXCEPT ![Manual] = "reserved"]
    /\ UNCHANGED <<closed, order, qstate, effects, owner, phase,
                   active, paused, maintenance>>

ManualAcquire ==
    /\ owner = None /\ receipt[Manual] = "reserved"
    /\ owner' = Manual /\ phase' = "reserved"
    /\ UNCHANGED <<closed, order, qstate, receipt, effects,
                   active, paused, maintenance>>

QueueClaim ==
    /\ owner = None /\ active = None /\ ~paused /\ ~maintenance
    /\ ~RecoveryRequired /\ ~HasReservation /\ ~closed
    /\ First # None
    /\ qstate[First] = "queued" /\ receipt[First] = "none"
    /\ owner' = First /\ phase' = "claimed"
    /\ qstate' = [qstate EXCEPT ![First] = "dispatching"]
    /\ UNCHANGED <<closed, order, receipt, effects,
                   active, paused, maintenance>>

QueueReserve ==
    /\ owner \in Q /\ phase = "claimed"
    /\ receipt' = [receipt EXCEPT ![owner] = "reserved"]
    /\ phase' = "reserved"
    /\ UNCHANGED <<closed, order, qstate, effects, owner,
                   active, paused, maintenance>>

NativeAccept ==
    /\ owner \in Requests /\ phase = "reserved"
    /\ active = None /\ ~maintenance /\ ~RecoveryRequired
    /\ ~closed /\ effects[owner] < 2
    /\ effects' = [effects EXCEPT ![owner] = @ + 1]
    /\ active' = owner /\ phase' = "native"
    /\ UNCHANGED <<closed, order, qstate, receipt, owner,
                   paused, maintenance>>

PersistReceipt ==
    /\ owner \in Requests /\ phase = "native"
    /\ receipt' = [receipt EXCEPT ![owner] = "accepted"]
    /\ phase' = "accepted"
    /\ UNCHANGED <<closed, order, qstate, effects, owner,
                   active, paused, maintenance>>

Finish ==
    /\ owner \in Requests /\ phase = "accepted"
    /\ qstate' = IF owner \in Q THEN [qstate EXCEPT ![owner] = "accepted"]
                 ELSE qstate
    /\ owner' = None /\ phase' = "idle"
    /\ UNCHANGED <<closed, order, receipt, effects, active,
                   paused, maintenance>>

DefinitelyUnsent ==
    /\ owner \in Requests /\ phase \in {"claimed", "reserved"}
    /\ receipt' = [receipt EXCEPT ![owner] = "none"]
    /\ qstate' = IF owner \in Q THEN [qstate EXCEPT ![owner] = "failed"]
                 ELSE qstate
    /\ paused' = IF owner \in Q THEN TRUE ELSE paused
    /\ owner' = None /\ phase' = "idle"
    /\ UNCHANGED <<closed, order, effects, active, maintenance>>

\* A transient catalog failure before the send service is entered leaves
\* the same item eligible for another attempt without any provider effect.
RequeueBeforeSend ==
    /\ owner \in Q /\ phase = "claimed" /\ receipt[owner] = "none"
    /\ qstate' = [qstate EXCEPT ![owner] = "queued"]
    /\ owner' = None /\ phase' = "idle"
    /\ UNCHANGED <<closed, order, receipt, effects, active, paused, maintenance>>

\* Startup reconciles durable claims and reservations; it never replays an
\* ambiguous effect. The negative control deliberately violates that rule.
Crash ==
    /\ owner # None \/ HasReservation
    /\ LET replay == UnsafeReplay /\ owner \in Q /\ phase = "native"
       IN /\ receipt' = [i \in Requests |->
                 IF replay /\ i = owner THEN "none"
                 ELSE IF receipt[i] = "reserved" THEN "uncertain"
                 ELSE receipt[i]]
          /\ qstate' = IF owner \in Q
               THEN [qstate EXCEPT ![owner] =
                    IF phase = "accepted" THEN "accepted"
                    ELSE IF replay THEN "queued" ELSE "uncertain"]
               ELSE qstate
          /\ paused' = IF owner \in Q /\ phase # "accepted"
                       THEN ~replay ELSE paused
    /\ owner' = None /\ phase' = "idle"
    /\ UNCHANGED <<closed, order, effects, active, maintenance>>

NativeDone ==
    /\ active # None /\ active' = None
    /\ UNCHANGED <<closed, order, qstate, receipt, effects,
                   owner, phase, paused, maintenance>>

Pause ==
    /\ owner = None /\ ~paused /\ Len(OpenQueue) > 0
    /\ paused' = TRUE
    /\ UNCHANGED <<closed, order, qstate, receipt, effects,
                   owner, phase, active, maintenance>>

Resume ==
    /\ owner = None /\ paused /\ ~closed /\ ~RecoveryRequired
    /\ \A i \in Q: qstate[i] # "uncertain"
    /\ IF First = None THEN TRUE ELSE ~closed /\ qstate[First] = "queued"
    /\ paused' = FALSE
    /\ UNCHANGED <<closed, order, qstate, receipt, effects,
                   owner, phase, active, maintenance>>

Edit(i) ==
    /\ owner = None /\ ~closed /\ qstate[i] = "failed"
    /\ qstate' = [qstate EXCEPT ![i] = "queued"]
    /\ UNCHANGED <<closed, order, receipt, effects, owner,
                   phase, active, paused, maintenance>>

Remove(i) ==
    /\ owner = None
    /\ qstate[i] \in {"queued", "failed"} \/
       (qstate[i] = "uncertain" /\ closed)
    /\ qstate' = [qstate EXCEPT ![i] = "removed"]
    /\ UNCHANGED <<closed, order, receipt, effects, owner,
                   phase, active, paused, maintenance>>

Reorder ==
    /\ owner = None /\ Len(OpenQueue) = 2
    /\ \A i \in Q: qstate[i] # "uncertain"
    /\ order' = <<order[2], order[1]>>
    /\ UNCHANGED <<closed, qstate, receipt, effects,
                   owner, phase, active, paused, maintenance>>

Close ==
    /\ ~closed /\ RecoveryRequired /\ owner = None /\ active = None /\ ~HasReservation
    /\ closed' = TRUE
    /\ qstate' = [i \in Q |-> IF qstate[i] \in ActiveStates
                             THEN "removed" ELSE qstate[i]]
    /\ paused' = IF Len(OpenQueue) > 0 THEN TRUE ELSE paused
    /\ UNCHANGED <<order, receipt, effects, owner, phase,
                   active, maintenance>>

Maintenance ==
    /\ maintenance' = ~maintenance
    /\ UNCHANGED <<closed, order, qstate, receipt, effects,
                   owner, phase, active, paused>>

Next == ManualReserve \/ ManualAcquire \/ QueueClaim \/ QueueReserve
     \/ NativeAccept \/ PersistReceipt \/ Finish \/ DefinitelyUnsent \/ RequeueBeforeSend \/ Crash
     \/ NativeDone \/ Pause \/ Resume \/ Reorder \/ Close \/ Maintenance
     \/ \E i \in Q: Edit(i) \/ Remove(i)

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ closed \in BOOLEAN
    /\ order \in {<<"q1", "q2">>, <<"q2", "q1">>}
    /\ qstate \in [Q -> ActiveStates \cup {"accepted", "removed"}]
    /\ receipt \in [Requests -> {"none", "reserved", "accepted", "uncertain"}]
    /\ effects \in [Requests -> 0..2]
    /\ owner \in Requests \cup {None}
    /\ phase \in {"idle", "claimed", "reserved", "native", "accepted"}
    /\ active \in Requests \cup {None}
    /\ paused \in BOOLEAN /\ maintenance \in BOOLEAN

AtMostOnce == \A i \in Requests: effects[i] <= 1
AcceptedEvidence ==
    /\ \A i \in Requests: receipt[i] = "accepted" => effects[i] = 1
    /\ \A i \in Q: qstate[i] = "accepted" => receipt[i] = "accepted"
SingleQueueOwner ==
    /\ \A i \in Q: (qstate[i] = "dispatching") <=> (owner = i)
    /\ owner \in Q => owner = First
    /\ (owner = None) <=> (phase = "idle")
UncertaintyPauses ==
    (\E i \in Q: qstate[i] = "uncertain") => paused
NoClosedQueueWork ==
    closed => OpenQueue = <<>> /\ ~HasReservation /\ owner = None

=============================================================================
