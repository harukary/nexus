--------------------------- MODULE ExecutionComposition ---------------------------
EXTENDS Naturals, FiniteSets
CONSTANTS QueueCount, Fault

\* Shared execution slice: Queue items registered on one immutable Thread,
\* one attached Goal Task result and one ordinary detached Task result.
\* Ordinary Task input can steer an existing native turn; Queue/Goal require a
\* fresh start. A durable send reservation is not yet the Thread lock.
Q == 1..QueueCount
G == QueueCount + 1
T == QueueCount + 2
Inputs == 1..(QueueCount + 2)
Producers == {G,T}
Runnable == {"active","waiting"}
Open == {"queued","dispatching","failed","uncertain"}

VARIABLES closed, queue, paused, receipt,  effects,
          goal, ready, notice, owner, phase, nativeBusy, archived,
          badStart, badGoal, badGeneration, badRecovery
vars == <<closed,queue,paused,receipt,effects,goal,ready,notice,
          owner,phase,nativeBusy,archived,badStart,badGoal,badGeneration,badRecovery>>

Remaining == {i \in Q: queue[i] \in Open}
Head == IF Remaining = {} THEN 0 ELSE CHOOSE i \in Remaining: \A j \in Remaining: i <= j
Recovery == closed \/ (\E i \in Inputs: receipt[i] = "uncertain")
Reserved == \E i \in Inputs: receipt[i] = "reserved"
Pending == Remaining # {} \/ Reserved \/ (~closed /\ Recovery) \/ nativeBusy \/
           goal \notin {"none","cancelled","complete"} \/ (goal # "none" /\ ~ready) \/
           notice[T] \notin {"done","abandoned"}
GoalOK == ~closed /\ goal \in Runnable /\ ready

Init ==
    /\ closed = FALSE /\ queue = [i \in Q |-> "queued"] /\ paused = FALSE
    /\ receipt = [i \in Inputs |-> "none"]
    /\ effects = [i \in Inputs |-> 0]
    /\ goal = "none" /\ ready = FALSE
    /\ notice = [i \in Producers |-> "pending"]
    /\ owner = 0 /\ phase = "idle" /\ nativeBusy = FALSE /\ archived = FALSE
    /\ badStart = FALSE /\ badGoal = FALSE /\ badGeneration = FALSE /\ badRecovery = FALSE

BeginGoal ==
    /\ ~archived /\ ~closed /\ goal = "none" /\ goal' = "waiting"
    /\ UNCHANGED <<closed,queue,paused,receipt,effects,ready,notice,
          owner,phase,nativeBusy,archived,badStart,badGoal,badGeneration,badRecovery>>

AttachedTaskFinished ==
    /\ goal # "none" /\ ~ready /\ ready' = TRUE
    /\ UNCHANGED <<closed,queue,paused,receipt,effects,goal,notice,
          owner,phase,nativeBusy,archived,badStart,badGoal,badGeneration,badRecovery>>

PauseGoal ==
    /\ goal \in Runnable /\ goal' = "paused"
    /\ UNCHANGED <<closed,queue,paused,receipt,effects,ready,notice,
          owner,phase,nativeBusy,archived,badStart,badGoal,badGeneration,badRecovery>>
ResumeGoal ==
    /\ ~closed /\ goal = "paused" /\ goal' = IF ready THEN "active" ELSE "waiting"
    /\ UNCHANGED <<closed,queue,paused,receipt,effects,ready,notice,
          owner,phase,nativeBusy,archived,badStart,badGoal,badGeneration,badRecovery>>
CancelGoal ==
    /\ goal \in Runnable \cup {"paused"} /\ goal' = "cancelled"
    /\ UNCHANGED <<closed,queue,paused,receipt,effects,ready,notice,
          owner,phase,nativeBusy,archived,badStart,badGoal,badGeneration,badRecovery>>
CompleteGoal ==
    /\ goal \in Runnable /\ notice[G] = "done" /\ goal' = "complete"
    /\ UNCHANGED <<closed,queue,paused,receipt,effects,ready,notice,
          owner,phase,nativeBusy,archived,badStart,badGoal,badGeneration,badRecovery>>

\* Goal/Task can reserve while the lock is occupied. A Goal's initial idle
\* observation may become stale; the native requireStart check is later.
ReserveProducer(i) ==
    /\ ~archived /\ ~closed /\ notice[i] = "pending" /\ receipt[i] = "none"
    /\ (~Recovery \/ Fault = "ignoreRecovery")
    /\ IF i = G THEN GoalOK /\ ~nativeBusy ELSE TRUE
    /\ notice' = [notice EXCEPT ![i] = "claimed"]
    /\ receipt' = [receipt EXCEPT ![i] = "reserved"]
    /\ goal' = IF i = G THEN "active" ELSE goal
    /\ UNCHANGED <<closed,queue,paused,effects,ready,owner,phase,nativeBusy,archived,
          badStart,badGoal,badGeneration,badRecovery>>

AcquireProducer(i) ==
    /\ owner = 0 /\ notice[i] = "claimed" /\ receipt[i] = "reserved"
    /\ owner' = i /\ phase' = "reserved"
    /\ UNCHANGED <<closed,queue,paused,receipt,effects,goal,ready,notice,
          nativeBusy,archived,badStart,badGoal,badGeneration,badRecovery>>

\* Queue checks durable activity, reserves the lock before async preparation,
\* and checks Goal/recovery again after preparation. Other producers can
\* reserve concurrently, but cannot acquire the lock.
QueueClaim ==
    /\ owner = 0 /\ ~archived /\ ~paused /\ ~nativeBusy /\ ~Recovery /\ ~Reserved
    /\ goal \notin Runnable /\ ~closed /\ Head # 0
    /\ queue[Head] = "queued"
    /\ owner' = Head /\ phase' = "claimed"
    /\ queue' = [queue EXCEPT ![Head] = "dispatching"]
    /\ UNCHANGED <<closed,paused,receipt,effects,goal,ready,notice,
          nativeBusy,archived,badStart,badGoal,badGeneration,badRecovery>>

QueueReserve ==
    /\ owner \in Q /\ phase = "claimed"
    /\ goal \notin Runnable \/ Fault = "ignoreGoal"
    /\ receipt' = [receipt EXCEPT ![owner] = "reserved"]
    /\ phase' = "reserved"
    /\ UNCHANGED <<closed,queue,paused,effects,goal,ready,notice,owner,nativeBusy,
          archived,badStart,badGoal,badGeneration,badRecovery>>

NeedsStart(i) == i # T
OwnerAllowed(i) == IF i \in Q THEN goal \notin Runnable ELSE IF i = G THEN GoalOK ELSE TRUE

\* This is the final native admission linearization point, not arrival of the
\* asynchronous acknowledgement. For ordinary Task input, nativeBusy can
\* represent steering the current turn instead of creating a second turn.
NativeEffect ==
    /\ owner \in Inputs /\ phase = "reserved" /\ effects[owner] < 2
    /\ ~closed
    /\ ~Recovery \/ Fault = "ignoreRecovery"
    /\ OwnerAllowed(owner) \/ Fault = "ignoreGoal"
    /\ ~NeedsStart(owner) \/ ~nativeBusy \/ Fault = "ignoreIdle"
    /\ effects' = [effects EXCEPT ![owner] = @ + 1]
    /\ phase' = "native" /\ nativeBusy' = TRUE
    /\ badStart' = (badStart \/ (NeedsStart(owner) /\ nativeBusy))
    /\ badGoal' = (badGoal \/ ~OwnerAllowed(owner))
    /\ badGeneration' = (badGeneration \/ closed)
    /\ badRecovery' = (badRecovery \/ Recovery)
    /\ UNCHANGED <<closed,queue,paused,receipt,goal,ready,notice,owner,archived>>

Persist ==
    /\ owner \in Inputs /\ phase = "native"
    /\ receipt' = [receipt EXCEPT ![owner] = "accepted"]
    /\ phase' = "persisted"
    /\ UNCHANGED <<closed,queue,paused,effects,goal,ready,notice,owner,
          nativeBusy,archived,badStart,badGoal,badGeneration,badRecovery>>

Settle ==
    /\ owner \in Inputs /\ phase = "persisted"
    /\ queue' = IF owner \in Q THEN [queue EXCEPT ![owner] = "accepted"] ELSE queue
    /\ notice' = IF owner \in Producers THEN [notice EXCEPT ![owner] = "done"] ELSE notice
    /\ owner' = 0 /\ phase' = "idle"
    /\ UNCHANGED <<closed,paused,receipt,effects,goal,ready,nativeBusy,archived,
          badStart,badGoal,badGeneration,badRecovery>>

\* An explicitly unsent failure releases a receipt. An ambiguous response,
\* or interrupted dispatch, leaves it uncertain even when no effect observed.
Unsent ==
    /\ owner \in Inputs /\ phase \in {"claimed","reserved"}
    /\ receipt' = [receipt EXCEPT ![owner] = "none"]
    /\ queue' = IF owner \in Q THEN [queue EXCEPT ![owner] = "failed"] ELSE queue
    /\ paused' = IF owner \in Q THEN TRUE ELSE paused
    /\ notice' = IF owner \in Producers THEN [notice EXCEPT ![owner] = "pending"] ELSE notice
    /\ owner' = 0 /\ phase' = "idle"
    /\ UNCHANGED <<closed,effects,goal,ready,nativeBusy,archived,
          badStart,badGoal,badGeneration,badRecovery>>

Lose ==
    /\ owner \in Inputs /\ phase \in {"reserved","native"}
    /\ IF phase = "native" THEN TRUE ELSE
        ~closed /\ ~Recovery /\ OwnerAllowed(owner) /\ (~NeedsStart(owner) \/ ~nativeBusy)
    /\ LET replay == Fault = "replayUncertain" /\ owner = T /\ phase = "native"
       IN receipt' = [receipt EXCEPT ![owner] = IF replay THEN "none" ELSE "uncertain"]
    /\ queue' = IF owner \in Q THEN [queue EXCEPT ![owner] = "uncertain"] ELSE queue
    /\ paused' = IF owner \in Q THEN TRUE ELSE paused
    /\ notice' = IF owner \in Producers THEN [notice EXCEPT ![owner] = "pending"] ELSE notice
    /\ owner' = 0 /\ phase' = "idle"
    /\ UNCHANGED <<closed,effects,goal,ready,nativeBusy,archived,
          badStart,badGoal,badGeneration,badRecovery>>

\* Recovery settles queue claims and reserved sends from durable evidence.
\* Producer notification/continuation claims expire independently; model
\* the eventual release as part of this abstract recovery action.
Crash ==
    /\ owner # 0 \/ Reserved
    /\ receipt' = [i \in Inputs |-> IF receipt[i] = "reserved" THEN "uncertain" ELSE receipt[i]]
    /\ queue' = [i \in Q |-> IF queue[i] = "dispatching"
                   THEN IF receipt[i] = "accepted" THEN "accepted" ELSE "uncertain" ELSE queue[i]]
    /\ paused' = (paused \/ (\E i \in Q: queue'[i] = "uncertain"))
    /\ notice' = [i \in Producers |-> IF notice[i] = "claimed" THEN "pending" ELSE notice[i]]
    /\ owner' = 0 /\ phase' = "idle"
    /\ UNCHANGED <<closed,effects,goal,ready,nativeBusy,archived,
          badStart,badGoal,badGeneration,badRecovery>>

\* Accepted receipt replay precedes native busy checks. Unknown acceptance
\* remains pending until explicit closure; it is not selected for retry.
Reconcile(i) ==
    /\ ~closed /\ notice[i] = "pending"
    /\ receipt[i] = "accepted"
    /\ notice' = [notice EXCEPT ![i] = "done"]
    /\ UNCHANGED <<closed,queue,paused,receipt,effects,goal,ready,owner,
          phase,nativeBusy,archived,badStart,badGoal,badGeneration,badRecovery>>

NativeDone ==
    /\ nativeBusy /\ nativeBusy' = FALSE
    /\ UNCHANGED <<closed,queue,paused,receipt,effects,goal,ready,notice,
          owner,phase,archived,badStart,badGoal,badGeneration,badRecovery>>

Close ==
    /\ ~closed /\ Recovery /\ ~nativeBusy
    /\ ((owner = 0 /\ ~Reserved /\ (goal = "none" \/ ready)) \/ Fault = "unsafeClose")
    /\ closed' = TRUE /\ archived' = TRUE
    /\ queue' = [i \in Q |-> IF queue[i] \in Open THEN "removed" ELSE queue[i]]
    /\ paused' = TRUE
    /\ goal' = IF goal \in {"none","cancelled","complete"} THEN goal ELSE "cancelled"
    /\ notice' = [i \in Producers |-> IF receipt[i] = "accepted" THEN "done" ELSE "abandoned"]
    /\ badGeneration' = (badGeneration \/ owner # 0 \/ Reserved \/ (goal # "none" /\ ~ready))
    /\ UNCHANGED <<receipt,effects,ready,owner,phase,nativeBusy,badStart,badGoal,badRecovery>>

Restore ==
    /\ archived /\ archived' = FALSE
    /\ UNCHANGED <<closed,queue,paused,receipt,effects,goal,ready,notice,owner,phase,nativeBusy,
          badStart,badGoal,badGeneration,badRecovery>>

Remove(i) ==
    /\ owner = 0 /\ queue[i] \in {"queued","failed","uncertain"}
    /\ queue[i] # "uncertain"
    /\ queue' = [queue EXCEPT ![i] = "removed"]
    /\ UNCHANGED <<closed,paused,receipt,effects,goal,ready,notice,
          owner,phase,nativeBusy,archived,badStart,badGoal,badGeneration,badRecovery>>

ResumeQueue ==
    /\ owner = 0 /\ paused /\ ~Recovery
    /\ \A i \in Q: queue[i] # "uncertain"
    /\ IF Head = 0 THEN TRUE ELSE ~closed /\ queue[Head] = "queued"
    /\ paused' = FALSE
    /\ UNCHANGED <<closed,queue,receipt,effects,goal,ready,notice,
          owner,phase,nativeBusy,archived,badStart,badGoal,badGeneration,badRecovery>>

Archive ==
    /\ ~archived /\ owner = 0 /\ ~Pending /\ archived' = TRUE
    /\ UNCHANGED <<closed,queue,paused,receipt,effects,goal,ready,notice,
          owner,phase,nativeBusy,badStart,badGoal,badGeneration,badRecovery>>

Next == BeginGoal \/ AttachedTaskFinished \/ PauseGoal \/ ResumeGoal \/ CancelGoal \/ CompleteGoal
     \/ QueueClaim \/ QueueReserve \/ NativeEffect \/ Persist \/ Settle \/ Unsent \/ Lose \/ Crash
     \/ NativeDone \/ Close \/ Restore \/ ResumeQueue \/ Archive
     \/ (\E i \in Q: Remove(i))
     \/ (\E i \in Producers: ReserveProducer(i) \/ AcquireProducer(i) \/ Reconcile(i))
Spec == Init /\ [][Next]_vars /\ WF_vars(Reconcile(T))

TypeOK ==
    /\ closed \in BOOLEAN
    /\ queue \in [Q -> Open \cup {"accepted","removed"}] /\ paused \in BOOLEAN
    /\ receipt \in [Inputs -> {"none","reserved","accepted","uncertain"}]
    /\ effects \in [Inputs -> 0..2]
    /\ goal \in Runnable \cup {"none","paused","cancelled","complete"} /\ ready \in BOOLEAN
    /\ notice \in [Producers -> {"pending","claimed","done","abandoned"}]
    /\ owner \in 0..(QueueCount+2)
    /\ phase \in {"idle","claimed","reserved","native","persisted"}
    /\ nativeBusy \in BOOLEAN /\ archived \in BOOLEAN
    /\ badStart \in BOOLEAN /\ badGoal \in BOOLEAN /\ badGeneration \in BOOLEAN /\ badRecovery \in BOOLEAN

AtMostOnce == \A i \in Inputs: effects[i] <= 1
NoOverlappingStart == ~badStart
SafeClosure == ~badGeneration
GoalAdmission == ~badGoal
NoDispatchDuringRecovery == ~badRecovery
ReceiptEvidence ==
    /\ \A i \in Inputs: receipt[i] = "accepted" => effects[i] = 1
    /\ \A i \in Q: queue[i] = "accepted" => receipt[i] = "accepted"
    /\ \A i \in Producers: notice[i] = "done" => receipt[i] = "accepted"
    /\ notice[T] = "abandoned" => closed /\ receipt[T] # "accepted"
ExclusiveOwner ==
    /\ (owner = 0) <=> (phase = "idle")
    /\ \A i \in Q: (queue[i] = "dispatching") <=> (owner = i)
    /\ owner \in Q => owner = Head
QueueIsolation == closed => Remaining = {}
ArchiveSafety == archived => ~Pending

ClosedTaskSettled == closed => notice[T] \in {"done","abandoned"}

=============================================================================
