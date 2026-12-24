------------------------------- MODULE TaskGoal -------------------------------
EXTENDS Naturals
CONSTANT Fault
VARIABLES closed, delivery, receipt, effects, nativeBusy, recovering, blockedClaim
vars == <<closed,delivery,receipt,effects,nativeBusy,recovering,blockedClaim>>
Init ==
    /\ closed = FALSE /\ delivery = "pending" /\ receipt = "none"
    /\ effects = 0 /\ nativeBusy = FALSE
    /\ recovering = FALSE /\ blockedClaim = FALSE
Claim ==
    /\ ~closed /\ delivery = "pending"
    /\ (~recovering \/ receipt = "accepted" \/ Fault = "retryWhileRecovering")
    /\ delivery' = "claimed"
    /\ blockedClaim' = (blockedClaim \/ (recovering /\ receipt # "accepted"))
    /\ UNCHANGED <<closed,receipt,effects,nativeBusy,recovering>>
Reserve ==
    /\ ~closed /\ ~recovering /\ delivery = "claimed" /\ receipt = "none"
    /\ receipt' = "reserved"
    /\ UNCHANGED <<closed,delivery,effects,nativeBusy,recovering,blockedClaim>>
Accept ==
    /\ receipt = "reserved" /\ delivery = "claimed" /\ ~closed
    /\ receipt' = "native" /\ effects' = 1 /\ nativeBusy' = TRUE
    /\ UNCHANGED <<closed,delivery,recovering,blockedClaim>>
Persist ==
    /\ receipt = "native" /\ delivery = "claimed"
    /\ receipt' = "accepted"
    /\ UNCHANGED <<closed,delivery,effects,nativeBusy,recovering,blockedClaim>>
Settle ==
    /\ delivery = "claimed" /\ receipt = "accepted"
    /\ delivery' = "done"
    /\ UNCHANGED <<closed,receipt,effects,nativeBusy,recovering,blockedClaim>>
Lose ==
    /\ delivery = "claimed" /\ receipt \in {"reserved","native"}
    /\ receipt' = "uncertain" /\ delivery' = "pending"
    /\ recovering' = TRUE
    /\ UNCHANGED <<closed,effects,nativeBusy,blockedClaim>>
ReleaseUnsent ==
    /\ receipt = "reserved" /\ delivery = "claimed"
    /\ receipt' = "none" /\ delivery' = "pending"
    /\ UNCHANGED <<closed,effects,nativeBusy,recovering,blockedClaim>>
RecoveryRequired ==
    /\ ~closed /\ ~recovering /\ receipt \notin {"reserved","native"}
    /\ recovering' = TRUE
    /\ UNCHANGED <<closed,delivery,receipt,effects,nativeBusy,blockedClaim>>
\* Recovery can be observed between a claim and native reservation.
DeferClaim ==
    /\ delivery = "claimed" /\ recovering /\ receipt \in {"none","uncertain"}
    /\ delivery' = "pending"
    /\ UNCHANGED <<closed,receipt,effects,nativeBusy,recovering,blockedClaim>>
\* A separate recovered provider state may remove the fence. No uncertain
\* receipt is converted to acceptance or discarded by this abstraction.
RecoveryResolved ==
    /\ ~closed /\ recovering /\ receipt # "uncertain"
    /\ recovering' = FALSE
    /\ UNCHANGED <<closed,delivery,receipt,effects,nativeBusy,blockedClaim>>
NativeDone ==
    /\ nativeBusy /\ nativeBusy' = FALSE
    /\ UNCHANGED <<closed,delivery,receipt,effects,recovering,blockedClaim>>
\* Explicit abandonment after known native idle.
Close ==
    /\ ~closed /\ ~nativeBusy /\ receipt \notin {"reserved","native"}
    /\ closed' = TRUE
    /\ delivery' = IF receipt = "accepted" THEN "done"
                   ELSE IF Fault = "leavePending" THEN "pending" ELSE "abandoned"
    /\ UNCHANGED <<receipt,effects,nativeBusy,recovering,blockedClaim>>
Next == Claim \/ Reserve \/ Accept \/ Persist \/ Settle \/ Lose
     \/ ReleaseUnsent \/ RecoveryRequired \/ DeferClaim \/ RecoveryResolved
     \/ NativeDone \/ Close
Spec == Init /\ [][Next]_vars
TypeOK ==
    /\ closed \in BOOLEAN /\ nativeBusy \in BOOLEAN /\ effects \in 0..1
    /\ recovering \in BOOLEAN /\ blockedClaim \in BOOLEAN
    /\ delivery \in {"pending","claimed","done","abandoned"}
    /\ receipt \in {"none","reserved","native","accepted","uncertain"}
AtMostOnce == effects <= 1
TruthfulDelivery == delivery = "done" => receipt = "accepted" /\ effects = 1
ClosedDisposition == closed => delivery \in {"done","abandoned"}
NoFalseAbandonment == delivery = "abandoned" => closed /\ receipt # "accepted"
NoBlockedClaim == ~blockedClaim
=============================================================================
