------------------------------ MODULE Worktree ------------------------------
EXTENDS Naturals
CONSTANT Fault
VARIABLES state, expected, revision, exists, dirty, referenced, allowed,
          outcome, calls, removedUnsafely
vars == <<state,expected,revision,exists,dirty,referenced,allowed,
          outcome,calls,removedUnsafely>>
Init ==
    /\ state = "none" /\ expected = 0 /\ revision = 0 /\ exists = TRUE
    /\ dirty \in BOOLEAN /\ referenced \in BOOLEAN /\ allowed \in BOOLEAN
    /\ outcome = "none" /\ calls = 0 /\ removedUnsafely = FALSE

Reserve(r) ==
    /\ state = "none" /\ state' = "running" /\ expected' = r
    /\ UNCHANGED <<revision,exists,dirty,referenced,allowed,outcome,calls,removedUnsafely>>

ChangeFlags ==
    /\ exists /\ dirty' \in BOOLEAN /\ referenced' \in BOOLEAN /\ allowed' \in BOOLEAN
    /\ UNCHANGED <<state,expected,revision,exists,outcome,calls,removedUnsafely>>
ReplaceCheckout ==
    /\ revision = 0 /\ revision' = 1 /\ exists' = TRUE
    /\ UNCHANGED <<state,expected,dirty,referenced,allowed,outcome,calls,removedUnsafely>>

CanRemove == exists /\ allowed /\ ~dirty /\ ~referenced /\ revision = expected
\* Synchronous final root/revision/reference/dirty checks and non-force Git
\* execution are one step; independent concurrent filesystem writers excluded.
Remove ==
    /\ state = "running" /\ outcome = "none" /\ calls < 2
    /\ exists /\ allowed /\ ~dirty /\ ~referenced
    /\ revision = expected \/ Fault = "ignoreRevision"
    /\ calls' = calls + 1
    /\ outcome' \in {"removed","unknown"}
    /\ exists' = IF outcome' = "removed" THEN FALSE ELSE exists
    /\ removedUnsafely' = (removedUnsafely \/ ~CanRemove)
    /\ UNCHANGED <<state,expected,revision,dirty,referenced,allowed>>
Reject ==
    /\ state = "running" /\ outcome = "none" /\ ~CanRemove
    /\ state' = "failed"
    /\ UNCHANGED <<expected,revision,exists,dirty,referenced,allowed,outcome,calls,removedUnsafely>>
Finish ==
    /\ state = "running" /\ outcome # "none"
    /\ state' = IF outcome = "removed" THEN "succeeded" ELSE "interrupted"
    /\ UNCHANGED <<expected,revision,exists,dirty,referenced,allowed,outcome,calls,removedUnsafely>>
Crash ==
    /\ state = "running" /\ state' = "interrupted"
    /\ UNCHANGED <<expected,revision,exists,dirty,referenced,allowed,outcome,calls,removedUnsafely>>

\* A replay with the same fingerprint observes the original durable receipt.
\* A different fingerprint is rejected; neither may re-execute a terminal key.
UnsafeRetry ==
    /\ Fault = "retryInterrupted" /\ state = "interrupted" /\ calls < 2
    /\ state' = "running" /\ outcome' = "none"
    /\ UNCHANGED <<expected,revision,exists,dirty,referenced,allowed,calls,removedUnsafely>>

Next == (\E r \in 0..1: Reserve(r)) \/ ChangeFlags \/ ReplaceCheckout
     \/ Remove \/ Reject \/ Finish \/ Crash \/ UnsafeRetry
Spec == Init /\ [][Next]_vars
TypeOK ==
    /\ state \in {"none","running","failed","succeeded","interrupted"}
    /\ expected \in 0..1 /\ revision \in 0..1
    /\ exists \in BOOLEAN /\ dirty \in BOOLEAN /\ referenced \in BOOLEAN /\ allowed \in BOOLEAN
    /\ outcome \in {"none","removed","unknown"} /\ calls \in 0..2 /\ removedUnsafely \in BOOLEAN
NoUnsafeRemoval == ~removedUnsafely
AtMostOnceGit == calls <= 1
TruthfulReceipt == state = "succeeded" => outcome = "removed" /\ calls = 1

=============================================================================
