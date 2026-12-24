------------------------ MODULE GoalContinuation ------------------------
EXTENDS Naturals, FiniteSets

\* A single captured continuation identity, possibly belonging to a managed
\* worker. A sibling Task may still be running. The replacement Goal/request
\* is represented but its own execution is outside this slice.
CONSTANTS UnsafeStale, UnsafeRecovery
Kinds == {"goal", "task", "worker"}
Runnable == {"active", "waiting"}
VARIABLES kind, goalVersion, requestVersion, closed, status,
          finished, siblingFinished, detached, claim, receipt, effects,
          busy, quotaOK, violation, recovering, badRecovery
vars == <<kind, goalVersion, requestVersion, closed, status,
          finished, siblingFinished, detached, claim, receipt, effects,
          busy, quotaOK, violation, recovering, badRecovery>>

Init ==
    /\ kind \in Kinds
    /\ goalVersion = 0 /\ requestVersion = 0 /\ closed = FALSE
    /\ status = IF kind = "goal" THEN "active" ELSE "waiting"
    /\ finished = (kind = "goal") /\ siblingFinished = (kind = "goal")
    /\ detached = FALSE /\ claim = "none" /\ receipt = "none"
    /\ effects = 0 /\ busy = FALSE /\ quotaOK = TRUE /\ violation = FALSE
    /\ recovering = FALSE /\ badRecovery = FALSE

Recovery == recovering \/ receipt = "uncertain" \/ closed

Current ==
    /\ ~closed /\ goalVersion = 0 /\ status \in Runnable
    /\ IF kind = "goal" THEN requestVersion = 0 /\ status = "active"
       ELSE finished /\ ~detached

\* An attached Task supersedes the captured, unaccepted automatic idle
\* request even if a poller is still observing quota. A later Task wakeup
\* has its own receipt and is represented by the kind = "task" slice.
AttachDuringIdle ==
    /\ kind = "goal" /\ Current /\ receipt = "none"
    /\ status' = "waiting" /\ requestVersion' = 1
    /\ UNCHANGED <<kind, goalVersion, closed, finished, siblingFinished, detached,
                   claim, receipt, effects, busy, quotaOK, violation, recovering, badRecovery>>

FinishTask ==
    /\ kind # "goal" /\ ~finished
    /\ finished' = TRUE
    /\ UNCHANGED <<kind, goalVersion, requestVersion, closed, status,
                   siblingFinished, detached, claim, receipt, effects, busy,
                   quotaOK, violation, recovering, badRecovery>>

FinishSibling ==
    /\ kind # "goal" /\ ~siblingFinished
    /\ siblingFinished' = TRUE
    /\ UNCHANGED <<kind, goalVersion, requestVersion, closed, status,
                   finished, detached, claim, receipt, effects, busy, quotaOK,
                   violation, recovering, badRecovery>>

Claim ==
    /\ Current /\ claim = "none"
    /\ (~Recovery \/ receipt = "accepted" \/ UnsafeRecovery)
    /\ badRecovery' = (badRecovery \/ (Recovery /\ receipt # "accepted"))
    /\ IF kind = "goal" THEN status = "active" ELSE TRUE
    /\ claim' = "preparing"
    /\ status' = IF kind = "goal" THEN status
                 ELSE IF siblingFinished THEN "active" ELSE "waiting"
    /\ UNCHANGED <<kind, goalVersion, requestVersion, closed,
                   finished, siblingFinished, detached, receipt, effects,
                   busy, quotaOK, violation, recovering>>

\* The final dispatch guard runs after asynchronous quota/idle observation.
\* An accepted receipt may be acknowledged even while native execution is busy.
Dispatch ==
    /\ claim = "preparing" /\ receipt = "none" /\ ~busy /\ quotaOK
    /\ ~Recovery
    /\ Current \/ UnsafeStale
    /\ receipt' = "accepted" /\ effects' = effects + 1
    /\ claim' = "acknowledging" /\ busy' = TRUE
    /\ violation' = (violation \/ ~Current)
    /\ UNCHANGED <<kind, goalVersion, requestVersion, closed, status,
                   finished, siblingFinished, detached, quotaOK, recovering, badRecovery>>

Uncertain ==
    /\ claim = "preparing" /\ receipt = "none" /\ ~busy /\ quotaOK
    /\ Current /\ ~Recovery
    /\ receipt' = "uncertain" /\ effects' \in {0,1}
    /\ claim' = "none"
    /\ UNCHANGED <<kind, goalVersion, requestVersion, closed, status,
                   finished, siblingFinished, detached, busy, quotaOK, violation, recovering, badRecovery>>

ReplayAccepted ==
    /\ claim = "preparing" /\ receipt = "accepted"
    /\ claim' = "acknowledging"
    /\ UNCHANGED <<kind, goalVersion, requestVersion, closed, status,
                   finished, siblingFinished, detached, receipt, effects,
                   busy, quotaOK, violation, recovering, badRecovery>>

Settle ==
    /\ claim = "acknowledging"
    /\ claim' = "done"
    /\ UNCHANGED <<kind, goalVersion, requestVersion, closed, status,
                   finished, siblingFinished, detached, receipt, effects,
                   busy, quotaOK, violation, recovering, badRecovery>>

Release ==
    /\ claim \in {"preparing", "acknowledging"}
    /\ claim' = "none"
    /\ UNCHANGED <<kind, goalVersion, requestVersion, closed, status,
                   finished, siblingFinished, detached, receipt, effects,
                   busy, quotaOK, violation, recovering, badRecovery>>

QuotaStop ==
    /\ claim = "preparing" /\ Current /\ ~quotaOK /\ receipt = "none"
    /\ (~Recovery \/ UnsafeRecovery)
    /\ badRecovery' = (badRecovery \/ Recovery)
    /\ status' = "usage_limited" /\ claim' = "none"
    /\ UNCHANGED <<kind, goalVersion, requestVersion, closed,
                   finished, siblingFinished, detached, receipt, effects,
                   busy, quotaOK, violation, recovering>>

Pause ==
    /\ status \in Runnable /\ status' = "paused"
    /\ UNCHANGED <<kind, goalVersion, requestVersion, closed,
                   finished, siblingFinished, detached, claim, receipt,
                   effects, busy, quotaOK, violation, recovering, badRecovery>>

Resume ==
    /\ ~Recovery /\ status \in Runnable \cup {"paused", "usage_limited"}
    /\ status' = IF kind = "goal" \/ (finished /\ siblingFinished)
                 THEN "active" ELSE "waiting"
    /\ requestVersion' = IF kind = "goal" THEN 1 ELSE requestVersion
    /\ UNCHANGED <<kind, goalVersion, closed, finished,
                   siblingFinished, detached, claim, receipt, effects,
                   busy, quotaOK, violation, recovering, badRecovery>>

Cancel ==
    /\ status # "cancelled" /\ status' = "cancelled"
    /\ UNCHANGED <<kind, goalVersion, requestVersion, closed,
                   finished, siblingFinished, detached, claim, receipt,
                   effects, busy, quotaOK, violation, recovering, badRecovery>>

Replace ==
    /\ ~Recovery /\ status = "cancelled" /\ goalVersion = 0
    /\ goalVersion' = 1 /\ status' = "active"
    /\ UNCHANGED <<kind, requestVersion, closed, finished,
                   siblingFinished, detached, claim, receipt, effects,
                   busy, quotaOK, violation, recovering, badRecovery>>

Close ==
    /\ ~closed /\ ~busy /\ finished /\ siblingFinished /\ receipt = "uncertain"
    /\ closed' = TRUE /\ status' = "cancelled"
    /\ UNCHANGED <<kind, goalVersion, requestVersion, finished,
                   siblingFinished, detached, claim, receipt, effects, busy,
                   quotaOK, violation, recovering, badRecovery>>

NativeActivity ==
    /\ busy' = ~busy
    /\ UNCHANGED <<kind, goalVersion, requestVersion, closed, status,
                   finished, siblingFinished, detached, claim, receipt,
                   effects, quotaOK, violation, recovering, badRecovery>>

QuotaObservation ==
    /\ quotaOK' = ~quotaOK
    /\ UNCHANGED <<kind, goalVersion, requestVersion, closed, status,
                   finished, siblingFinished, detached, claim, receipt,
                   effects, busy, violation, recovering, badRecovery>>

\* The provider may become unavailable while quota or idle admission is in flight.
RecoveryObservation ==
    /\ ~closed /\ recovering' = ~recovering
    /\ UNCHANGED <<kind, goalVersion, requestVersion, closed, status,
                   finished, siblingFinished, detached, claim, receipt, effects,
                   busy, quotaOK, violation, badRecovery>>

\* Terminal marking and Goal activation are independent of provider admission.
DeferredTerminal ==
    /\ Current /\ kind # "goal" /\ siblingFinished /\ status = "waiting"
    /\ Recovery /\ receipt # "accepted" /\ claim = "none"
    /\ status' = "active"
    /\ UNCHANGED <<kind, goalVersion, requestVersion, closed,
                   finished, siblingFinished, detached, claim, receipt, effects,
                   busy, quotaOK, violation, recovering, badRecovery>>

Next == FinishTask \/ FinishSibling \/ Claim \/ Dispatch \/ Uncertain
     \/ ReplayAccepted \/ Settle \/ Release \/ QuotaStop \/ Pause \/ Resume
     \/ Cancel \/ Replace \/ Close \/ NativeActivity \/ QuotaObservation
     \/ RecoveryObservation \/ DeferredTerminal \/ AttachDuringIdle
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ kind \in Kinds /\ goalVersion \in 0..1 /\ requestVersion \in 0..1
    /\ closed \in BOOLEAN
    /\ status \in Runnable \cup {"paused", "usage_limited", "cancelled"}
    /\ finished \in BOOLEAN /\ siblingFinished \in BOOLEAN /\ detached \in BOOLEAN
    /\ claim \in {"none", "preparing", "acknowledging", "done"}
    /\ receipt \in {"none", "accepted", "uncertain"} /\ effects \in 0..2
    /\ busy \in BOOLEAN /\ quotaOK \in BOOLEAN /\ violation \in BOOLEAN
    /\ recovering \in BOOLEAN /\ badRecovery \in BOOLEAN
NoStaleContinuation == ~violation
AtMostOnce == effects <= 1
TruthfulAck == claim = "done" => receipt = "accepted" /\ effects = 1
ClosedGoal == closed => status = "cancelled"
NoRecoveryWork == ~badRecovery

=============================================================================
