-------------------------- MODULE TaskResultRouting --------------------------
EXTENDS Naturals
CONSTANT Fault
VARIABLES owner, phase, goalReceipt, taskReceipt, settled, failure
vars == <<owner,phase,goalReceipt,taskReceipt,settled,failure>>

\* The attachment is authoritative. A failure before its lookup or after
\* accepting a Goal input never establishes absence of the attachment.
Init ==
    /\ owner \in {"goal","ordinary"}
    /\ phase = "lookup" /\ goalReceipt = FALSE /\ taskReceipt = FALSE
    /\ settled = FALSE /\ failure = FALSE
Lookup ==
    /\ phase = "lookup"
    /\ phase' = IF owner = "goal" THEN "claim" ELSE "ordinary"
    /\ UNCHANGED <<owner,goalReceipt,taskReceipt,settled,failure>>
Fail ==
    /\ phase \in {"lookup","claim","ack"} /\ ~failure
    /\ failure' = TRUE
    /\ phase' = IF Fault = "fallback" THEN "ordinary" ELSE "retry"
    /\ UNCHANGED <<owner,goalReceipt,taskReceipt,settled>>
Retry ==
    /\ phase = "retry"
    /\ phase' = "lookup"
    /\ UNCHANGED <<owner,goalReceipt,taskReceipt,settled,failure>>
Claim ==
    /\ phase = "claim"
    /\ phase' = IF goalReceipt THEN "ack" ELSE "sendGoal"
    /\ UNCHANGED <<owner,goalReceipt,taskReceipt,settled,failure>>
SendGoal ==
    /\ phase = "sendGoal"
    /\ goalReceipt' = TRUE /\ phase' = "ack"
    /\ UNCHANGED <<owner,taskReceipt,settled,failure>>
SendOrdinary ==
    /\ phase = "ordinary"
    /\ taskReceipt' = TRUE /\ phase' = "done" /\ settled' = TRUE
    /\ UNCHANGED <<owner,goalReceipt,failure>>
Acknowledge ==
    /\ phase = "ack"
    /\ phase' = "done" /\ settled' = TRUE
    /\ UNCHANGED <<owner,goalReceipt,taskReceipt,failure>>
Next == Lookup \/ Fail \/ Retry \/ Claim \/ SendGoal \/ SendOrdinary \/ Acknowledge
Spec == Init /\ [][Next]_vars
ExclusiveResultRoute == (owner = "goal" => ~taskReceipt) /\ ~(goalReceipt /\ taskReceipt)
TruthfulSettlement == settled => (goalReceipt \/ taskReceipt)
=============================================================================
