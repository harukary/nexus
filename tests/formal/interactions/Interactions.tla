--------------------------- MODULE Interactions ---------------------------
EXTENDS Naturals

\* One persisted approval and one question in one immutable Thread. Two clients
\* can race on the same revision. A positive pending observation is assumed
\* authoritative for reopening; delayed pending-list snapshots are not covered.
CONSTANTS UnsafeRevision
VARIABLES closed, approval, approvalDecision, approvalNative,
          question, revision, clientRevision, answer, questionNative,
          staleClaim, approvalCalls, questionEffects
vars == <<closed, approval, approvalDecision, approvalNative,
          question, revision, clientRevision, answer, questionNative,
          staleClaim, approvalCalls, questionEffects>>

Init ==
    /\ closed = FALSE /\ approval = "pending"
    /\ approvalDecision = "none" /\ approvalNative = "none"
    /\ question = "open" /\ revision = 0 /\ clientRevision = 0
    /\ answer = "none" /\ questionNative = "pending"
    /\ staleClaim = FALSE /\ approvalCalls = 0 /\ questionEffects = 0

ClaimApproval(d) ==
    /\ ~closed /\ approval = "pending"
    /\ approval' = "forwarding" /\ approvalDecision' = d
    /\ UNCHANGED <<closed, approvalNative, question, revision, clientRevision,
                   answer, questionNative, staleClaim, approvalCalls, questionEffects>>

NativeApproval ==
    /\ approval = "forwarding" /\ approvalCalls = 0
    /\ approvalCalls' = 1 /\ approvalNative' = approvalDecision
    /\ UNCHANGED <<closed, approval, approvalDecision, question, revision,
                   clientRevision, answer, questionNative, staleClaim, questionEffects>>

LoseApproval ==
    /\ approval = "forwarding"
    /\ approval' = "uncertain"
    /\ UNCHANGED <<closed, approvalDecision, approvalNative, question,
                   revision, clientRevision, answer, questionNative, staleClaim,
                   approvalCalls, questionEffects>>

ConfirmApproval ==
    /\ ~closed /\ approval \in {"forwarding", "uncertain"}
    /\ approvalNative # "none" /\ approvalNative = approvalDecision
    /\ approval' = approvalNative
    /\ UNCHANGED <<closed, approvalDecision, approvalNative, question,
                   revision, clientRevision, answer, questionNative, staleClaim,
                   approvalCalls, questionEffects>>

RefreshClient ==
    /\ clientRevision' = revision
    /\ UNCHANGED <<closed, approval, approvalDecision, approvalNative,
                   question, revision, answer, questionNative, staleClaim,
                   approvalCalls, questionEffects>>

EditAnswer ==
    /\ ~closed /\ question = "open" /\ revision < 5
    /\ revision' = revision + 1
    /\ UNCHANGED <<closed, approval, approvalDecision, approvalNative,
                   question, clientRevision, answer, questionNative, staleClaim,
                   approvalCalls, questionEffects>>

ClaimQuestion(d) ==
    /\ ~closed /\ question = "open" /\ questionNative = "pending"
    /\ revision < 5
    /\ clientRevision = revision \/ UnsafeRevision
    /\ question' = "forwarding" /\ revision' = revision + 1 /\ answer' = d
    /\ staleClaim' = (staleClaim \/ (clientRevision # revision))
    /\ UNCHANGED <<closed, approval, approvalDecision, approvalNative,
                   clientRevision, questionNative, approvalCalls, questionEffects>>

NativeQuestion ==
    /\ question = "forwarding" /\ questionNative = "pending"
    /\ questionNative' = answer /\ questionEffects' = questionEffects + 1
    /\ UNCHANGED <<closed, approval, approvalDecision, approvalNative,
                   question, revision, clientRevision, answer, staleClaim, approvalCalls>>

LoseQuestion ==
    /\ question = "forwarding"
    /\ question' = "uncertain" /\ revision' = revision + 1
    /\ UNCHANGED <<closed, approval, approvalDecision, approvalNative,
                   clientRevision, answer, questionNative, staleClaim, approvalCalls,
                   questionEffects>>

Reopen ==
    /\ ~closed /\ question = "uncertain" /\ questionNative = "pending"
    /\ revision < 5
    /\ question' = "open" /\ revision' = revision + 1
    /\ UNCHANGED <<closed, approval, approvalDecision, approvalNative,
                   clientRevision, answer, questionNative, staleClaim, approvalCalls,
                   questionEffects>>

ConfirmQuestion ==
    /\ ~closed /\ question \in {"forwarding", "uncertain", "open"}
    /\ questionNative # "pending" /\ questionNative = answer
    /\ question' = questionNative /\ revision' = revision + 1
    /\ UNCHANGED <<closed, approval, approvalDecision, approvalNative,
                   clientRevision, answer, questionNative, staleClaim, approvalCalls,
                   questionEffects>>

Close ==
    /\ ~closed /\ approval # "forwarding"
    /\ question # "forwarding"
    /\ (approval = "uncertain" \/ question = "uncertain")
    /\ closed' = TRUE
    /\ approval' = IF approval = "pending" THEN "orphaned" ELSE approval
    /\ question' = IF question = "open" THEN "uncertain" ELSE question
    /\ revision' = IF question = "open" THEN revision + 1 ELSE revision
    /\ UNCHANGED <<approvalDecision, approvalNative, clientRevision, answer,
                   questionNative, staleClaim, approvalCalls, questionEffects>>

Next == NativeApproval \/ LoseApproval \/ ConfirmApproval
     \/ RefreshClient \/ EditAnswer \/ NativeQuestion \/ LoseQuestion
     \/ Reopen \/ ConfirmQuestion \/ Close
     \/ (\E d \in {"accept","decline"}: ClaimApproval(d))
     \/ (\E d \in {"resolved","cancelled"}: ClaimQuestion(d))
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ closed \in BOOLEAN
    /\ approval \in {"pending","forwarding","uncertain","orphaned","accept","decline"}
    /\ approvalDecision \in {"none","accept","decline"}
    /\ approvalNative \in {"none","accept","decline"}
    /\ question \in {"open","forwarding","uncertain","resolved","cancelled"}
    /\ revision \in 0..7 /\ clientRevision \in 0..7
    /\ answer \in {"none","resolved","cancelled"}
    /\ questionNative \in {"pending","resolved","cancelled"}
    /\ staleClaim \in BOOLEAN /\ approvalCalls \in 0..1 /\ questionEffects \in 0..1
NoStaleRevision == ~staleClaim
AtMostOnce == approvalCalls <= 1 /\ questionEffects <= 1
TruthfulOutcome ==
    /\ approval \in {"accept","decline"} => approval = approvalNative /\ approval = approvalDecision
    /\ question \in {"resolved","cancelled"} => question = questionNative /\ question = answer
NoClosedForwarding ==
    closed =>
      approval \notin {"pending","forwarding"} /\ question \notin {"open","forwarding"}

=============================================================================
