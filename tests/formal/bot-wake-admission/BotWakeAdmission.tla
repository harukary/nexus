----------------------- MODULE BotWakeAdmission -----------------------
EXTENDS Naturals, FiniteSets

\* Bounded design model for Nexus Bots wake state machine (docs/design/bots-design.md §3.2).
\* Verifies:
\* 1. Validity at actual send time (beforeDispatch): Pause/Delete/revision/Home change blocks send.
\* 2. Separation of native send vs durable receipt (conversation_send_requests):
\*    crash after send before receipt settles as `uncertain` without retrying.
\* 3. At-most-once acceptance per wake (wakeAcceptCount[w] <= 1).
\* 4. Wakes outside the fixed batch are never modified by the in-flight batch.
\* 5. Only peer messages can expire without Bot deletion (revision/Home/Pause returns wake to `pending`).
\* 6. Crash during `claimed` recovers cleanly back to `pending`.

CONSTANTS
    UnsafeSkipSendTimeCheck,   \* Skips atomic beforeDispatch validity check at actual send time
    UnsafeRetryUncertain,      \* Retries an uncertain send instead of halting for Needs you
    UnsafeCancelOnRevision     \* Cancels wakes on revision/Home change instead of returning to pending

Wakes == {1, 2}
Batches == 1..3

VARIABLES
    invalidation,
    wakeState,          \* [Wakes -> {"absent", "pending", "claimed", "accepted", "uncertain", "cancelled"}]
    wakeAcceptCount,    \* [Wakes -> 0..2] (actual Home deliveries per wake)
    paused,             \* BOOLEAN
    deleted,            \* BOOLEAN
    revision,           \* 0..1
    homeId,             \* 0..1 (changes on Home manual reset)
    batchStage,         \* "idle" | "claimed" | "sent_unrecorded" | "sent_recorded"
    batchId,            \* 0..3
    batchWakes,         \* SUBSET Wakes (fixed when claimed)
    batchRev,           \* 0..1
    batchHomeId,        \* 0..1
    receipts,           \* SUBSET Batches (durable conversation_send_requests receipts)
    invalidSendObserved \* BOOLEAN (tracks send executed while paused/deleted/stale)

vars == <<invalidation, wakeState, wakeAcceptCount, paused, deleted, revision, homeId,
          batchStage, batchId, batchWakes, batchRev, batchHomeId,
          receipts, invalidSendObserved>>

Init ==
    /\ invalidation = "none"
    /\ wakeState = [w \in Wakes |-> "absent"]
    /\ wakeAcceptCount = [w \in Wakes |-> 0]
    /\ paused = FALSE
    /\ deleted = FALSE
    /\ revision = 0
    /\ homeId = 0
    /\ batchStage = "idle"
    /\ batchId = 0
    /\ batchWakes = {}
    /\ batchRev = 0
    /\ batchHomeId = 0
    /\ receipts = {}
    /\ invalidSendObserved = FALSE

ArriveWake(w) ==
    /\ ~deleted
    /\ wakeState[w] = "absent"
    /\ wakeState' = [wakeState EXCEPT ![w] = "pending"]
    /\ UNCHANGED <<wakeAcceptCount, paused, deleted, revision, homeId,
                   batchStage, batchId, batchWakes, batchRev, batchHomeId,
                   receipts, invalidSendObserved>>

ClaimBatch ==
    /\ batchStage = "idle"
    /\ ~paused /\ ~deleted
    /\ batchId < 3
    /\ LET pending == {w \in Wakes : wakeState[w] = "pending"}
       \* At the daily limit only responses are eligible, so any nonempty subset may be fixed.
       IN \E chosen \in (SUBSET pending) \ {{}} :
          /\ batchId' = batchId + 1
          /\ batchWakes' = chosen
          /\ batchRev' = revision
          /\ batchHomeId' = homeId
          /\ batchStage' = "claimed"
          /\ wakeState' = [w \in Wakes |-> IF w \in chosen THEN "claimed" ELSE wakeState[w]]
    /\ UNCHANGED <<wakeAcceptCount, paused, deleted, revision, homeId, receipts, invalidSendObserved>>

\* Crash while claimed (before any send): safely requeue batch wakes back to pending (or cancel if deleted).
CrashRecoverClaimed ==
    /\ batchStage = "claimed"
    /\ wakeState' = [w \in Wakes |->
            IF w \in batchWakes
            THEN (IF deleted THEN "cancelled" ELSE "pending")
            ELSE wakeState[w]]
    /\ batchStage' = "idle"
    /\ batchWakes' = {}
    /\ UNCHANGED <<wakeAcceptCount, paused, deleted, revision, homeId, batchId,
                   batchRev, batchHomeId, receipts, invalidSendObserved>>

\* Actual send attempt with atomic beforeDispatch validity check.
\* Outcome A: Send succeeds AND durable receipt is persisted.
SendWithReceipt ==
    /\ batchStage = "claimed"
    /\ LET valid == (~paused /\ ~deleted /\ batchRev = revision /\ batchHomeId = homeId)
       IN IF valid \/ UnsafeSkipSendTimeCheck
          THEN /\ \A w \in batchWakes : wakeAcceptCount[w] < 2
               /\ wakeAcceptCount' = [w \in Wakes |-> IF w \in batchWakes THEN wakeAcceptCount[w] + 1 ELSE wakeAcceptCount[w]]
               /\ receipts' = receipts \cup {batchId}
               /\ batchStage' = "sent_recorded"
               /\ invalidSendObserved' = (invalidSendObserved \/ ~valid)
               /\ UNCHANGED <<wakeState, batchWakes>>
          ELSE /\ wakeState' = [w \in Wakes |->
                    IF w \in batchWakes
                    THEN (IF deleted \/ UnsafeCancelOnRevision THEN "cancelled" ELSE "pending")
                    ELSE wakeState[w]]
               /\ batchStage' = "idle"
               /\ batchWakes' = {}
               /\ UNCHANGED <<wakeAcceptCount, receipts, invalidSendObserved>>
    /\ UNCHANGED <<paused, deleted, revision, homeId, batchId, batchRev, batchHomeId>>

\* Outcome B: Send succeeds at backend, but Host crashes BEFORE persisting receipt.
SendCrashBeforeReceipt ==
    /\ batchStage = "claimed"
    /\ LET valid == (~paused /\ ~deleted /\ batchRev = revision /\ batchHomeId = homeId)
       IN /\ (valid \/ UnsafeSkipSendTimeCheck)
          /\ \A w \in batchWakes : wakeAcceptCount[w] < 2
          /\ wakeAcceptCount' = [w \in Wakes |-> IF w \in batchWakes THEN wakeAcceptCount[w] + 1 ELSE wakeAcceptCount[w]]
          /\ batchStage' = "sent_unrecorded"
          /\ invalidSendObserved' = (invalidSendObserved \/ ~valid)
    /\ UNCHANGED <<wakeState, paused, deleted, revision, homeId, batchId, batchWakes,
                   batchRev, batchHomeId, receipts>>

\* Settle after receipt exists (normal path or crash-recovery replay): never sends again.
SettleFromReceipt ==
    /\ batchStage = "sent_recorded"
    /\ batchId \in receipts
    /\ wakeState' = [w \in Wakes |-> IF w \in batchWakes THEN "accepted" ELSE wakeState[w]]
    /\ batchStage' = "idle"
    /\ batchWakes' = {}
    /\ UNCHANGED <<wakeAcceptCount, paused, deleted, revision, homeId, batchId,
                   batchRev, batchHomeId, receipts, invalidSendObserved>>

\* Recovery after crash where send happened without durable receipt:
\* Safe: mark uncertain and stop (never retry). Unsafe: retry and double-deliver.
RecoverUnrecordedSend ==
    /\ batchStage = "sent_unrecorded"
    /\ batchId \notin receipts
    /\ IF UnsafeRetryUncertain
       THEN /\ \A w \in batchWakes : wakeAcceptCount[w] < 2
            /\ wakeAcceptCount' = [w \in Wakes |-> IF w \in batchWakes THEN wakeAcceptCount[w] + 1 ELSE wakeAcceptCount[w]]
            /\ receipts' = receipts \cup {batchId}
            /\ wakeState' = [w \in Wakes |-> IF w \in batchWakes THEN "accepted" ELSE wakeState[w]]
            /\ batchStage' = "idle"
            /\ batchWakes' = {}
       ELSE /\ wakeState' = [w \in Wakes |-> IF w \in batchWakes THEN "uncertain" ELSE wakeState[w]]
            /\ batchStage' = "idle"
            /\ batchWakes' = {}
            /\ UNCHANGED <<wakeAcceptCount, receipts>>
    /\ UNCHANGED <<paused, deleted, revision, homeId, batchId, batchRev, batchHomeId, invalidSendObserved>>

TogglePause ==
    /\ ~deleted
    /\ paused' = ~paused
    /\ UNCHANGED <<wakeState, wakeAcceptCount, deleted, revision, homeId,
                   batchStage, batchId, batchWakes, batchRev, batchHomeId,
                   receipts, invalidSendObserved>>

UpdateRevision ==
    /\ ~deleted /\ revision = 0
    /\ revision' = 1
    /\ UNCHANGED <<wakeState, wakeAcceptCount, paused, deleted, homeId,
                   batchStage, batchId, batchWakes, batchRev, batchHomeId,
                   receipts, invalidSendObserved>>

ResetHome ==
    /\ ~deleted /\ homeId = 0
    /\ homeId' = 1
    /\ UNCHANGED <<wakeState, wakeAcceptCount, paused, deleted, revision,
                   batchStage, batchId, batchWakes, batchRev, batchHomeId,
                   receipts, invalidSendObserved>>

DeleteBot ==
    /\ ~deleted
    /\ deleted' = TRUE
    /\ paused' = TRUE
    /\ wakeState' = [w \in Wakes |-> IF wakeState[w] = "pending" THEN "cancelled" ELSE wakeState[w]]
    /\ UNCHANGED <<wakeAcceptCount, revision, homeId, batchStage, batchId,
                   batchWakes, batchRev, batchHomeId, receipts, invalidSendObserved>>

Terminated ==
    /\ deleted
    /\ batchStage = "idle"
    /\ UNCHANGED vars

Ordinary ==
    \/ \E w \in Wakes : ArriveWake(w)
    \/ ClaimBatch
    \/ CrashRecoverClaimed
    \/ SendWithReceipt
    \/ SendCrashBeforeReceipt
    \/ SettleFromReceipt
    \/ RecoverUnrecordedSend
    \/ TogglePause
    \/ UpdateRevision
    \/ ResetHome
    \/ DeleteBot
    \/ Terminated

Reasons == {"recipient_deleted", "sender_deleted", "message_expired", "permission_revoked"}

\* Wake 2 alone is a peer message. Release all its siblings only before dispatch.
Invalidate(reason) ==
    /\ ~deleted /\ wakeState[2] \in {"pending", "claimed"}
    /\ wakeState[2] = "claimed" => batchStage = "claimed"
    /\ invalidation' = reason
    /\ wakeState' = [w \in Wakes |-> IF w = 2 THEN "cancelled"
       ELSE IF 2 \in batchWakes /\ w \in batchWakes THEN "pending" ELSE wakeState[w]]
    /\ batchStage' = IF 2 \in batchWakes THEN "idle" ELSE batchStage
    /\ batchWakes' = IF 2 \in batchWakes THEN {} ELSE batchWakes
    /\ UNCHANGED <<wakeAcceptCount, paused, deleted, revision, homeId, batchId,
                    batchRev, batchHomeId, receipts, invalidSendObserved>>

Next == (Ordinary /\ UNCHANGED invalidation) \/ (\E r \in Reasons : Invalidate(r))

Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ wakeState \in [Wakes -> {"absent", "pending", "claimed", "accepted", "uncertain", "cancelled"}]
    /\ wakeAcceptCount \in [Wakes -> 0..2]
    /\ paused \in BOOLEAN
    /\ deleted \in BOOLEAN
    /\ revision \in 0..1
    /\ homeId \in 0..1
    /\ batchStage \in {"idle", "claimed", "sent_unrecorded", "sent_recorded"}
    /\ batchId \in 0..3
    /\ batchWakes \subseteq Wakes
    /\ batchRev \in 0..1
    /\ batchHomeId \in 0..1
    /\ receipts \subseteq Batches
    /\ invalidSendObserved \in BOOLEAN

ValidAtSendTime == ~invalidSendObserved
AtMostOncePerWake == \A w \in Wakes : wakeAcceptCount[w] <= 1
NoCancelWithoutDelete == ~deleted => \A w \in Wakes :
    wakeState[w] = "cancelled" => (w = 2 /\ invalidation \in Reasons)
BatchDisjointFromPending == \A w \in Wakes : wakeState[w] = "pending" => w \notin batchWakes
=========================================================================
