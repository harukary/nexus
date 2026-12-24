-------------------------- MODULE ReleaseHandoff --------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Fault
Candidates == {"a","b"}
Phases == {"none","selected","launching","starting","ready","interrupted","rolled_back","recovery_required"}
VARIABLES phase, pointer, owners, claim, launched, receipt, admitted
vars == <<phase,pointer,owners,claim,launched,receipt,admitted>>

Init ==
    /\ phase = "none" /\ pointer = "old"
    /\ owners = {"old"} /\ claim = "none"
    /\ launched = FALSE /\ receipt = "none" /\ admitted = FALSE

Record ==
    /\ phase = "none" /\ phase' = "selected"
    /\ UNCHANGED <<pointer,owners,claim,launched,receipt,admitted>>
Select ==
    /\ phase = "selected" /\ pointer = "old" /\ pointer' = "candidate"
    /\ UNCHANGED <<phase,owners,claim,launched,receipt,admitted>>
OldExit ==
    /\ "old" \in owners /\ owners' = owners \ {"old"}
    /\ UNCHANGED <<phase,pointer,claim,launched,receipt,admitted>>
InterruptBeforeSelection ==
    /\ phase = "selected" /\ pointer = "old" /\ owners = {}
    /\ phase' = "interrupted"
    /\ UNCHANGED <<pointer,owners,claim,launched,receipt,admitted>>

Launch(p) ==
    /\ phase = "selected" /\ pointer = "candidate" /\ owners = {}
    /\ phase' = "launching" /\ claim' = p /\ launched' = TRUE
    /\ UNCHANGED <<pointer,owners,receipt,admitted>>
Start(p) ==
    /\ phase = "launching" /\ claim = p /\ owners = {}
    /\ phase' = "starting" /\ owners' = {p}
    /\ UNCHANGED <<pointer,claim,launched,receipt,admitted>>
Compete(p) ==
    /\ Fault = "ignoreExclusiveOwner" /\ owners # {} /\ p \notin owners
    /\ owners' = owners \cup {p}
    /\ UNCHANGED <<phase,pointer,claim,launched,receipt,admitted>>
Crash(p) ==
    /\ p \in owners /\ owners' = owners \ {p}
    /\ UNCHANGED <<phase,pointer,claim,launched,receipt,admitted>>
Fence ==
    /\ phase \in {"launching","starting"} /\ owners = {}
    /\ phase' = "recovery_required"
    /\ UNCHANGED <<pointer,owners,claim,launched,receipt,admitted>>

Confirm(p) ==
    /\ phase = "starting" /\ owners # {}
    /\ ((p = claim /\ p \in owners) \/ Fault = "ignoreReceiptOwner")
    /\ phase' = "ready" /\ receipt' = p
    /\ UNCHANGED <<pointer,owners,claim,launched,admitted>>
Admit ==
    /\ ~admitted /\ phase = "ready" /\ receipt \in owners
    /\ admitted' = TRUE
    /\ UNCHANGED <<phase,pointer,owners,claim,launched,receipt>>
Rollback ==
    /\ pointer = "candidate" /\ owners = {}
    /\ (phase = "selected" \/ (Fault = "rollbackAfterLaunch" /\ launched))
    /\ phase' = "rolled_back" /\ pointer' = "old"
    /\ UNCHANGED <<owners,claim,launched,receipt,admitted>>

Next == Record \/ Select \/ OldExit \/ InterruptBeforeSelection \/ Fence \/ Admit \/ Rollback
     \/ (\E p \in Candidates: Launch(p) \/ Start(p) \/ Compete(p) \/ Crash(p) \/ Confirm(p))
Spec == Init /\ [][Next]_vars
TypeOK ==
    /\ phase \in Phases /\ pointer \in {"old","candidate"}
    /\ owners \subseteq Candidates \cup {"old"}
    /\ claim \in Candidates \cup {"none"} /\ receipt \in Candidates \cup {"none"}
    /\ launched \in BOOLEAN /\ admitted \in BOOLEAN
ExclusiveDatabaseOwner == Cardinality(owners) <= 1
MatchingReadyReceipt == phase = "ready" => launched /\ receipt = claim /\ receipt \in Candidates /\ pointer = "candidate"
NoRollbackAfterLaunch == phase = "rolled_back" => ~launched
AdmissionAfterReady == admitted => receipt = claim /\ receipt \in Candidates /\ phase = "ready"
=============================================================================
