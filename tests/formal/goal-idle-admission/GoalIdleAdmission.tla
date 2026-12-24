------------------------- MODULE GoalIdleAdmission -------------------------
EXTENDS Naturals

\* One Goal segment, bounded to four accepted automatic turns. Direct mode
\* may reach four; restricted/unverified mode may not dispatch at three.
CONSTANTS UnsafeBudget, UnsafeApproval, UnsafeWaiting
Modes == {"direct", "native_controlled", "unverified"}
Decisions == {"clear", "pending", "denied"}
VARIABLES mode, decision, phase, count, waiting, checkpoint, badBudget, badApproval
vars == <<mode, decision, phase, count, waiting, checkpoint, badBudget, badApproval>>

Init ==
    /\ mode \in Modes
    /\ decision = "clear" /\ phase = "ready" /\ count = 0
    /\ waiting = FALSE /\ checkpoint = FALSE /\ badBudget = FALSE /\ badApproval = FALSE

ObservePolicy ==
    /\ mode' \in Modes
    /\ UNCHANGED <<decision, phase, count, waiting, checkpoint, badBudget, badApproval>>

ObserveApproval ==
    /\ decision' \in Decisions
    /\ UNCHANGED <<mode, phase, count, waiting, checkpoint, badBudget, badApproval>>

\* Acceptance and the counter charge are the same durable transition.
Accept ==
    /\ phase = "ready" /\ count < 4
    /\ (~waiting \/ UnsafeWaiting)
    /\ (mode = "direct" \/ count < 3 \/ UnsafeBudget)
    /\ (decision = "clear" \/ UnsafeApproval)
    /\ phase' = "accepted" /\ count' = count + 1
    /\ badBudget' = (badBudget \/ (mode # "direct" /\ count >= 3))
    /\ badApproval' = (badApproval \/ decision # "clear")
    /\ UNCHANGED <<mode, decision, waiting, checkpoint>>

Complete ==
    /\ phase = "accepted" /\ phase' = "ready"
    /\ UNCHANGED <<mode, decision, count, waiting, checkpoint, badBudget, badApproval>>

Block ==
    /\ phase = "ready" /\ ~waiting
    /\ (decision = "denied" \/ (decision # "pending" /\ mode # "direct" /\ count >= 3))
    /\ phase' = "blocked"
    /\ UNCHANGED <<mode, decision, count, waiting, checkpoint, badBudget, badApproval>>

ExplicitResume ==
    /\ phase = "blocked" /\ decision # "pending"
    /\ phase' = "ready" /\ decision' = "clear" /\ count' = 0
    /\ UNCHANGED <<mode, waiting, checkpoint, badBudget, badApproval>>

\* One Task may take ownership before an idle dispatch. Its terminal
\* notification is not an automatic idle acceptance.
AttachTask ==
    /\ ~checkpoint /\ ~waiting /\ phase = "ready"
    /\ waiting' = TRUE
    /\ UNCHANGED <<mode, decision, phase, count, checkpoint, badBudget, badApproval>>

TaskCheckpoint ==
    /\ ~checkpoint /\ waiting /\ phase = "ready"
    /\ waiting' = FALSE /\ checkpoint' = TRUE /\ count' = 0
    /\ UNCHANGED <<mode, decision, phase, badBudget, badApproval>>

\* Polling, receipt replay, duplicate terminal events and restart have no
\* acceptance or counter-reset effect. A completed checkpoint is one-shot.
ReplayOrRestart == UNCHANGED vars
Next == ObservePolicy \/ ObserveApproval \/ Accept \/ Complete \/ Block
        \/ ExplicitResume \/ AttachTask \/ TaskCheckpoint \/ ReplayOrRestart
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ mode \in Modes /\ decision \in Decisions
    /\ phase \in {"ready", "accepted", "blocked"} /\ count \in 0..4
    /\ checkpoint \in BOOLEAN /\ waiting \in BOOLEAN
    /\ badBudget \in BOOLEAN /\ badApproval \in BOOLEAN
NoRestrictedOverflow == ~badBudget
NoUnresolvedApprovalDispatch == ~badApproval
NoIdleWhileWaiting == waiting => phase # "accepted"
=============================================================================
