------------------------- MODULE AutomationSettlement -------------------------
EXTENDS Naturals
CONSTANT Fault
Schedules == {"preserve","recurring","onceKeep","onceDelete"}
Terminal == {"accepted","failed","skipped","uncertain","interrupted"}
Receipts == {"none","reserved","accepted","uncertain"}
Proposals == {"accepted","failed","skipped","uncertain","interrupted"}
VARIABLES schedule, definition, stage, receipt, claims, proposal, recovered, timing, reply, badConflict
vars == <<schedule,definition,stage,receipt,claims,proposal,recovered,timing,reply,badConflict>>

Init ==
    /\ schedule \in Schedules /\ definition = "enabled"
    /\ stage = "absent" /\ receipt = "none" /\ claims = 0
    /\ proposal = "none" /\ recovered = FALSE /\ timing = "due"
    /\ reply = "none" /\ badConflict = FALSE

\* A fixed manual request UUID maps to one exact actor/job/revision/interval option hash.
\* A retained row remains authoritative even if the definition was deleted.
Submit ==
    /\ claims < 2
    /\ IF stage = "absent" \/ (Fault = "reclaimReceipt" /\ stage \in Terminal /\ definition # "deleted")
       THEN /\ stage' = "preparing" /\ claims' = claims+1 /\ receipt' = "none"
            /\ proposal' = "none" /\ recovered' = FALSE /\ reply' = "queued"
       ELSE /\ reply' = "queued"
            /\ UNCHANGED <<stage,claims,receipt,proposal,recovered>>
    /\ UNCHANGED <<schedule,definition,timing,badConflict>>

ConflictingRequest ==
    /\ stage # "absent"
    /\ reply' = IF Fault = "ignoreFingerprint" THEN "queued" ELSE "conflict"
    /\ badConflict' = (badConflict \/ reply' = "queued")
    /\ UNCHANGED <<schedule,definition,stage,receipt,claims,proposal,recovered,timing>>

Dispatch ==
    /\ stage = "preparing" /\ stage' = "dispatching"
    /\ UNCHANGED <<schedule,definition,receipt,claims,proposal,recovered,timing,reply,badConflict>>

Evidence ==
    /\ stage = "dispatching"
    /\ receipt \in {"none","reserved"}
    /\ receipt' \in IF receipt = "none" THEN {"reserved","accepted","uncertain"} ELSE {"accepted","uncertain"}
    /\ UNCHANGED <<schedule,definition,stage,claims,proposal,recovered,timing,reply,badConflict>>

Canonical(e,p) ==
    IF e = "accepted" THEN "accepted"
    ELSE IF e \in {"reserved","uncertain"} THEN "uncertain" ELSE p

Disposition(s,o,recovery) ==
    IF recovery THEN "disabled"
    ELSE IF s = "onceDelete" /\ o = "accepted" THEN "deleted"
    ELSE IF o \in {"uncertain","interrupted"} \/
       (s \notin {"recurring","preserve"} /\ (o = "skipped" \/ (s = "onceKeep" /\ o = "accepted")))
    THEN "disabled" ELSE "enabled"

NextTiming(s,o,d) ==
    IF d # "enabled" \/ s \notin {"recurring","preserve"} THEN "none"
    ELSE IF s = "preserve" THEN "due"
    ELSE IF o = "failed" THEN "error" ELSE "normal"

\* The repository settles using exact current durable evidence, not the
\* callback's proposed outcome. Recovery disables the definition; it never
\* replays the uncertain dispatch. Normal timing follows committed outcome.
Settle(p,recovery) ==
    /\ stage \in {"preparing","dispatching"}
    /\ IF recovery THEN p = (IF stage = "dispatching" THEN "uncertain" ELSE "interrupted")
       ELSE IF stage = "preparing" THEN p \in {"skipped","failed","uncertain"}
       ELSE p \in {"failed","uncertain"} \/ (p = "accepted" /\ receipt = "accepted")
    /\ LET outcome == IF Fault = "callbackWins" THEN p ELSE Canonical(receipt,p)
           timingOutcome == IF Fault = "scheduleFromCallback" THEN p ELSE outcome
       IN /\ stage' = outcome
          /\ definition' = Disposition(schedule,timingOutcome,recovery)
          /\ timing' = IF Fault = "shiftManual" /\ schedule = "preserve" /\ definition' = "enabled"
                    THEN "normal" ELSE NextTiming(schedule,timingOutcome,definition')
    /\ proposal' = p /\ recovered' = recovery
    /\ UNCHANGED <<schedule,receipt,claims,reply,badConflict>>

Next == Submit \/ ConflictingRequest \/ Dispatch \/ Evidence
     \/ (\E p \in Proposals, recovery \in BOOLEAN: Settle(p,recovery))
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ schedule \in Schedules /\ definition \in {"enabled","disabled","deleted"}
    /\ stage \in Terminal \cup {"absent","preparing","dispatching"} /\ receipt \in Receipts
    /\ claims \in 0..2 /\ proposal \in Proposals \cup {"none"} /\ recovered \in BOOLEAN
    /\ timing \in {"due","none","normal","error"} /\ reply \in {"none","queued","conflict"}
    /\ badConflict \in BOOLEAN

DurableEvidenceWins == stage \in Terminal => stage = Canonical(receipt,proposal)
DispositionFollowsOutcome == stage \in Terminal =>
    definition = Disposition(schedule,stage,recovered) /\ timing = NextTiming(schedule,stage,definition)
OneRunPerRequest == claims <= 1
ConflictRejected == ~badConflict

=============================================================================
