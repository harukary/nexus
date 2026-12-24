------------------------- MODULE WorkerComposition -------------------------
EXTENDS Naturals, FiniteSets
CONSTANTS ManagedCount, OrdinaryCount, Fault, ExploreChanges

Workers == 1..(ManagedCount + OrdinaryCount)
Managed(w) == w <= ManagedCount
Runnable == {"active","waiting"}
NoGoal == 2
Initial == [phase |-> "new", rev |-> 0, goal |-> NoGoal,
            detached |-> FALSE, seen |-> FALSE, claim |-> 0, issued |-> 0,
            expired |-> FALSE, receipt |-> "none", effects |-> 0, ack |-> FALSE]
VARIABLES workers, closed, definition, writable, goalId, goalStatus, busy,
          badLaunch, badResult, badAck
vars == <<workers,closed,definition,writable,goalId,goalStatus,busy,
          badLaunch,badResult,badAck>>

Init ==
    /\ workers = [w \in Workers |-> Initial]
    /\ closed = FALSE /\ definition = 0 /\ writable = TRUE
    /\ goalId = 0 /\ goalStatus = "active" /\ busy = FALSE
    /\ badLaunch = FALSE /\ badResult = FALSE /\ badAck = FALSE

Recovery == \E w \in Workers: workers[w].receipt = "uncertain"

\* One stable Task request key per worker. Preparation observes the parent,
\* definition and writable-worker policy, then waits outside the parent lock.
Prepare(w) ==
    /\ ~closed /\ workers[w].phase = "new"
    /\ ~Managed(w) \/ (writable /\ ~Recovery)
    /\ workers' = [workers EXCEPT ![w].phase = "prepared",
                   ![w].rev = definition]
    /\ UNCHANGED <<closed,definition,writable,goalId,goalStatus,busy,
                   badLaunch,badResult,badAck>>

LaunchAllowed(w) ==
    IF Managed(w) THEN ~closed /\
                       workers[w].rev = definition /\ writable /\ ~Recovery
    ELSE ~closed /\ ~Recovery

\* Only Goal-attached launches are modeled. Reservation/spawn and attachment
\* happen within the synchronous admitted launch boundary. Replay of the same
\* request observes its existing Task; it never launches a second process.
Launch(w) ==
    /\ workers[w].phase = "prepared" /\ goalStatus \in Runnable
    /\ LaunchAllowed(w) \/ Fault = "skipLaunchCheck"
    /\ workers' = [workers EXCEPT ![w].phase = "running",
                   ![w].goal = goalId]
    /\ goalStatus' = "waiting"
    /\ badLaunch' = (badLaunch \/ ~LaunchAllowed(w))
    /\ UNCHANGED <<closed,definition,writable,goalId,busy,badResult,badAck>>

RevokeWrite ==
    /\ ExploreChanges /\ writable /\ writable' = FALSE
    /\ UNCHANGED <<workers,closed,definition,goalId,goalStatus,busy,
                   badLaunch,badResult,badAck>>

EditDefinition ==
    /\ ExploreChanges /\ definition = 0 /\ definition' = 1
    /\ UNCHANGED <<workers,closed,writable,goalId,goalStatus,busy,
                   badLaunch,badResult,badAck>>

Attached(w) == workers[w].goal = goalId /\ ~workers[w].detached
Remaining == {w \in Workers: Attached(w) /\ workers[w].phase = "running"}
Current(w) ==
    /\ ~closed /\ Attached(w) /\ goalStatus \in Runnable

Finish(w) ==
    /\ workers[w].phase = "running"
    /\ workers' = [workers EXCEPT ![w].phase = "terminal"]
    /\ UNCHANGED <<closed,definition,writable,goalId,goalStatus,busy,
                   badLaunch,badResult,badAck>>

\* The Task notifier marks terminal evidence even when delivery is skipped.
\* An initial observed result can attempt a continuation while siblings run.
\* The durable attachment owns later retries, independently of the Task's
\* finish-notification acknowledgement.
Observe(w) ==
    /\ workers[w].phase = "terminal" /\ ~workers[w].seen
    /\ LET attempt == Current(w)
       IN /\ workers' = [workers EXCEPT ![w].seen = TRUE,
               ![w].claim = IF attempt THEN 1 ELSE 0,
               ![w].issued = IF attempt THEN 1 ELSE 0]
          /\ goalStatus' = IF attempt THEN
                  IF Remaining = {} THEN "active" ELSE "waiting"
                  ELSE goalStatus
    /\ UNCHANGED <<closed,definition,writable,goalId,busy,
                   badLaunch,badResult,badAck>>

\* Two distinct claim identities model takeover of an expired/released
\* attachment lease. Old callbacks may still arrive. Receipt identity is
\* independent of the claim token.
Expire(w) ==
    /\ workers[w].claim = 1 /\ ~workers[w].expired
    /\ workers' = [workers EXCEPT ![w].expired = TRUE]
    /\ UNCHANGED <<closed,definition,writable,goalId,goalStatus,busy,
                   badLaunch,badResult,badAck>>

Retry(w) ==
    /\ workers[w].seen /\ ~workers[w].ack /\ Current(w)
    /\ goalStatus = "active" /\ Remaining = {}
    /\ workers[w].issued < 2
    /\ workers[w].claim = 0 \/ workers[w].expired
    /\ workers' = [workers EXCEPT ![w].issued = @ + 1,
                   ![w].claim = workers[w].issued + 1, ![w].expired = FALSE]
    /\ UNCHANGED <<closed,definition,writable,goalId,goalStatus,busy,
                   badLaunch,badResult,badAck>>

Release(w) ==
    /\ workers[w].claim # 0 /\ ~workers[w].ack
    /\ workers' = [workers EXCEPT ![w].claim = 0, ![w].expired = FALSE]
    /\ UNCHANGED <<closed,definition,writable,goalId,goalStatus,busy,
                   badLaunch,badResult,badAck>>

\* Accepted receipt replay never sends a second native input. An ambiguous
\* send may have had one effect; the model never guesses that it was unsent.
Send(w,outcome) ==
    /\ workers[w].claim # 0 /\ workers[w].seen /\ ~busy
    /\ Current(w) \/ Fault = "skipResultCheck"
    /\ ~Recovery \/ Fault = "replayUncertain"
    /\ workers[w].receipt = "none" \/
       (Fault = "replayUncertain" /\ workers[w].receipt = "uncertain")
    /\ workers[w].effects < 2
    /\ workers' = [workers EXCEPT ![w].receipt = outcome,
                   ![w].effects = @ + 1]
    /\ busy' = TRUE
    /\ badResult' = (badResult \/ ~Current(w))
    /\ UNCHANGED <<closed,definition,writable,goalId,goalStatus,badLaunch,badAck>>

Acknowledge(w,t) ==
    /\ workers[w].claim # 0 /\ workers[w].receipt = "accepted"
    /\ t \in 1..workers[w].issued
    /\ t = workers[w].claim \/ Fault = "ignoreLease"
    /\ workers' = [workers EXCEPT ![w].ack = TRUE, ![w].claim = 0,
                   ![w].expired = FALSE]
    /\ badAck' = (badAck \/ t # workers[w].claim)
    /\ UNCHANGED <<closed,definition,writable,goalId,goalStatus,busy,
                   badLaunch,badResult>>

NativeDone ==
    /\ busy /\ busy' = FALSE
    /\ UNCHANGED <<workers,closed,definition,writable,goalId,goalStatus,
                   badLaunch,badResult,badAck>>

Pause ==
    /\ goalStatus \in Runnable /\ goalStatus' = "paused"
    /\ UNCHANGED <<workers,closed,definition,writable,goalId,busy,
                   badLaunch,badResult,badAck>>

Resume ==
    /\ ~closed /\ goalStatus = "paused"
    /\ goalStatus' = IF Remaining = {} THEN "active" ELSE "waiting"
    /\ UNCHANGED <<workers,closed,definition,writable,goalId,busy,
                   badLaunch,badResult,badAck>>

Cancel ==
    /\ goalStatus \in Runnable \cup {"paused"} /\ goalStatus' = "cancelled"
    /\ UNCHANGED <<workers,closed,definition,writable,goalId,busy,
                   badLaunch,badResult,badAck>>

Replace ==
    /\ ~closed /\ ExploreChanges /\ goalStatus = "cancelled" /\ goalId = 0
    /\ goalId' = 1 /\ goalStatus' = "active"
    /\ UNCHANGED <<workers,closed,definition,writable,busy,
                   badLaunch,badResult,badAck>>

\* Closure is irreversible and cannot detach a running worker as if it stopped.
Close ==
    /\ ~closed /\ ~busy /\ Recovery /\ Remaining = {}
    /\ \A w \in Workers: workers[w].phase # "running"
    /\ closed' = TRUE /\ goalStatus' = "cancelled"
    /\ UNCHANGED <<workers,definition,writable,goalId,busy,badLaunch,badResult,badAck>>

Next == RevokeWrite \/ EditDefinition \/ Close \/ NativeDone \/
        Pause \/ Resume \/ Cancel \/ Replace
     \/ (\E w \in Workers: Prepare(w) \/ Launch(w) \/ Finish(w) \/
                           Observe(w) \/ Expire(w) \/ Retry(w) \/ Release(w))
     \/ (\E w \in Workers, outcome \in {"accepted","uncertain"}: Send(w,outcome))
     \/ (\E w \in Workers, t \in 1..2: Acknowledge(w,t))

Spec == Init /\ [][Next]_vars /\ (\A w \in Workers: WF_vars(Observe(w)))

TypeOK ==
    /\ workers \in [Workers -> [phase:{"new","prepared","running","terminal"},
         rev:0..1,goal:0..2,detached:BOOLEAN,seen:BOOLEAN,
         claim:0..2,issued:0..2,expired:BOOLEAN,receipt:{"none","accepted","uncertain"},
         effects:0..2,ack:BOOLEAN]]
    /\ closed \in BOOLEAN /\ definition \in 0..1 /\ writable \in BOOLEAN
    /\ goalId \in 0..1 /\ goalStatus \in Runnable \cup {"paused","cancelled"}
    /\ busy \in BOOLEAN /\ badLaunch \in BOOLEAN /\ badResult \in BOOLEAN /\ badAck \in BOOLEAN
NoStaleLaunch == ~badLaunch
NoStaleResult == ~badResult
AtMostOnceResult == \A w \in Workers: workers[w].effects <= 1
LeaseFence == ~badAck
TruthfulAck == \A w \in Workers:
    workers[w].ack => workers[w].receipt = "accepted" /\ workers[w].effects = 1
AttachmentIsolation == \A w \in Workers: ~workers[w].detached
ClosedGoal == closed => goalStatus = "cancelled" /\ Remaining = {}

=============================================================================
