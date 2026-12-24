----------------------- MODULE GoalRequestClaim -----------------------
EXTENDS Naturals, FiniteSets

\* The poll snapshot can outlive the request it was selected from.
CONSTANT UnsafeGoalIdOnly
NoRequest == 2
Requests == 0..1
VARIABLES current, ownsToken, recordedBy, snapshot, stage, receipts
vars == <<current, ownsToken, recordedBy, snapshot, stage, receipts>>

Init ==
    /\ current = 0 /\ recordedBy = NoRequest /\ ownsToken = FALSE
    /\ snapshot = NoRequest /\ stage = "idle" /\ receipts = {}

Observe ==
    /\ stage = "idle" /\ recordedBy = NoRequest /\ ~ownsToken
    /\ snapshot' = current /\ stage' = "captured"
    /\ UNCHANGED <<current, ownsToken, recordedBy, receipts>>

\* Another worker can accept and settle without changing the poll snapshot.
OtherWorkerAccepted ==
    /\ recordedBy = NoRequest /\ ~ownsToken /\ current \notin receipts
    /\ receipts' = receipts \cup {current} /\ recordedBy' = current
    /\ UNCHANGED <<current, ownsToken, snapshot, stage>>

ReplaceRequest ==
    /\ current = 0
    /\ current' = 1 /\ recordedBy' = NoRequest /\ ownsToken' = FALSE
    /\ UNCHANGED <<snapshot, stage, receipts>>

ClaimSnapshot ==
    /\ stage = "captured" /\ recordedBy = NoRequest /\ ~ownsToken
    /\ (snapshot = current \/ UnsafeGoalIdOnly)
    /\ ownsToken' = TRUE /\ stage' = "claimed"
    /\ UNCHANGED <<current, recordedBy, snapshot, receipts>>

NativeAccept ==
    /\ stage = "claimed" /\ ownsToken /\ snapshot = current
    /\ snapshot \notin receipts
    /\ receipts' = receipts \cup {snapshot} /\ stage' = "accepted"
    /\ UNCHANGED <<current, ownsToken, recordedBy, snapshot>>

ReplayAccepted ==
    /\ stage = "claimed" /\ snapshot \in receipts
    /\ stage' = "accepted"
    /\ UNCHANGED <<current, ownsToken, recordedBy, snapshot, receipts>>

\* A token cleared by replacement cannot settle the new row, even when
\* the older request has a durable accepted receipt.
Settle ==
    /\ stage = "accepted"
    /\ recordedBy' = IF ownsToken THEN snapshot ELSE recordedBy
    /\ ownsToken' = FALSE /\ snapshot' = NoRequest /\ stage' = "idle"
    /\ UNCHANGED <<current, receipts>>

Abandon ==
    /\ stage \in {"captured", "claimed", "accepted"}
    /\ ownsToken' = FALSE /\ snapshot' = NoRequest /\ stage' = "idle"
    /\ UNCHANGED <<current, recordedBy, receipts>>

Next == Observe \/ OtherWorkerAccepted \/ ReplaceRequest \/ ClaimSnapshot
     \/ NativeAccept \/ ReplayAccepted \/ Settle \/ Abandon
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ current \in Requests /\ snapshot \in Requests \cup {NoRequest}
    /\ recordedBy \in Requests \cup {NoRequest} /\ ownsToken \in BOOLEAN
    /\ stage \in {"idle", "captured", "claimed", "accepted"}
    /\ receipts \subseteq Requests
CurrentLease == ownsToken => snapshot = current
RequestReceiptMatch ==
    recordedBy # NoRequest => (recordedBy = current /\ current \in receipts)
=========================================================================
