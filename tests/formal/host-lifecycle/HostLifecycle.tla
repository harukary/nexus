-------------------------- MODULE HostLifecycle --------------------------
EXTENDS Naturals, TLC
CONSTANT Fault
RestartActive == {"draining","restarting"}
UpdateActive == {"building","draining","restarting"}
VARIABLES restart, update, kind, force, work, native, schedule, build,
          selected, booted, eligible, ready, result, badAdmission, badDrain, badActivation
vars == <<restart,update,kind,force,work,native,schedule,build,
          selected,booted,eligible,ready,result,badAdmission,badDrain,badActivation>>
Reserved == restart \in RestartActive \/ update \in UpdateActive
Barrier == restart \in RestartActive \/ update \in {"draining","restarting"}
Init ==
    /\ restart = "idle" /\ update = "none" /\ kind = "none"
    /\ force = FALSE /\ work \in BOOLEAN /\ native \in {"unknown","idle"}
    /\ schedule = FALSE /\ build = "old" /\ selected = "old"
    /\ booted = FALSE /\ eligible = FALSE /\ ready = FALSE /\ result = "none"
    /\ badAdmission = FALSE /\ badDrain = FALSE /\ badActivation = FALSE

Begin(k,f) ==
    /\ kind = "none" /\ ~Reserved
    /\ kind' = k /\ force' = f
    /\ restart' = IF k = "update" THEN "idle" ELSE IF f THEN "restarting" ELSE "draining"
    /\ update' = IF k = "update" THEN "building" ELSE update
    /\ UNCHANGED <<work,native,schedule,build,selected,booted,eligible,ready,result,badAdmission,badDrain,badActivation>>

AdmitWork ==
    /\ ~work /\ ~booted /\ (~Barrier \/ Fault = "ignoreBarrier")
    /\ work' = TRUE /\ badAdmission' = (badAdmission \/ Barrier)
    /\ UNCHANGED <<restart,update,kind,force,native,schedule,build,selected,booted,eligible,ready,result,badDrain,badActivation>>
WorkDone ==
    /\ work /\ work' = FALSE
    /\ UNCHANGED <<restart,update,kind,force,native,schedule,build,selected,booted,eligible,ready,result,badAdmission,badDrain,badActivation>>
ObserveNative ==
    /\ native = "unknown" /\ native' \in {"idle","unavailable","error"}
    /\ UNCHANGED <<restart,update,kind,force,work,schedule,build,selected,booted,eligible,ready,result,badAdmission,badDrain,badActivation>>

\* The maintenance reservation is held while work is still admitted.
FinishBuild ==
    /\ update = "building" /\ ~booted
    /\ build' \in {"target","wrong"}
    /\ update' = IF build' = "target" THEN "draining" ELSE "failed"
    /\ restart' = IF build' = "target" THEN "draining" ELSE restart
    /\ UNCHANGED <<kind,force,work,native,schedule,selected,booted,eligible,ready,result,badAdmission,badDrain,badActivation>>
Drain ==
    /\ restart = "draining" /\ ~work /\ native \in {"idle","unavailable"} /\ ~booted
    /\ restart' = "restarting"
    /\ update' = IF kind = "update" THEN "restarting" ELSE update
    /\ UNCHANGED <<kind,force,work,native,schedule,build,selected,booted,eligible,ready,result,badAdmission,badDrain,badActivation>>
Expire ==
    /\ restart \in RestartActive /\ ~booted
    /\ restart' = "failed"
    /\ update' = IF update \in {"draining","restarting"} THEN "failed" ELSE update
    /\ UNCHANGED <<kind,force,work,native,schedule,build,selected,booted,eligible,ready,result,badAdmission,badDrain,badActivation>>
Schedule ==
    /\ restart = "restarting" /\ ~schedule /\ ~booted
    /\ kind = "restart" \/ (update = "restarting" /\ build = "target")
    /\ schedule' = TRUE
    /\ badDrain' = (badDrain \/ (~force /\ (work \/ native \notin {"idle","unavailable"})))
    /\ UNCHANGED <<restart,update,kind,force,work,native,build,selected,booted,eligible,ready,result,badAdmission,badActivation>>

CanActivate == restart = "restarting" /\ update = "restarting" /\ schedule /\ build = "target"
Activate ==
    /\ kind = "update" /\ selected = "old" /\ ~booted
    /\ (CanActivate \/ Fault = "activateWithoutApproval")
    /\ selected' = "target" /\ badActivation' = (badActivation \/ ~CanActivate)
    /\ UNCHANGED <<restart,update,kind,force,work,native,schedule,build,booted,eligible,ready,result,badAdmission,badDrain>>

\* Bind and correlate recovery evidence, but do not settle a verified update.
Boot ==
    /\ kind # "none" /\ ~booted
    /\ booted' = TRUE
    /\ eligible' = (restart = "restarting" /\ schedule /\
        (kind = "restart" \/ (update = "restarting" /\ build = "target" /\ selected = "target")))
    /\ update' = IF update \in UpdateActive /\ ~eligible' THEN "interrupted" ELSE update
    /\ restart' = "idle" /\ work' = FALSE
    /\ UNCHANGED <<kind,force,native,schedule,build,selected,ready,result,badAdmission,badDrain,badActivation>>
ConfirmReady ==
    /\ booted /\ ~ready /\ result = "none"
    /\ ready' = TRUE
    /\ result' = IF eligible \/ Fault = "ignoreStartupEvidence" THEN "completed" ELSE "interrupted"
    /\ update' = IF kind = "update" /\ eligible THEN "completed" ELSE update
    /\ UNCHANGED <<restart,kind,force,work,native,schedule,build,selected,booted,eligible,badAdmission,badDrain,badActivation>>
StartupFails ==
    /\ booted /\ ~ready /\ result = "none"
    /\ result' = "interrupted"
    /\ update' = IF update \in UpdateActive THEN "interrupted" ELSE update
    /\ UNCHANGED <<restart,kind,force,work,native,schedule,build,selected,booted,eligible,ready,badAdmission,badDrain,badActivation>>

Next == (\E k \in {"restart","update"}: Begin(k,FALSE))
     \/ Begin("restart",TRUE) \/ AdmitWork \/ WorkDone \/ ObserveNative
     \/ FinishBuild \/ Drain \/ Expire \/ Schedule \/ Activate \/ Boot \/ ConfirmReady \/ StartupFails
Spec == Init /\ [][Next]_vars
TypeOK ==
    /\ restart \in {"idle","draining","restarting","failed"}
    /\ update \in UpdateActive \cup {"none","failed","interrupted","completed"}
    /\ kind \in {"none","restart","update"} /\ force \in BOOLEAN
    /\ work \in BOOLEAN /\ native \in {"unknown","idle","unavailable","error"}
    /\ schedule \in BOOLEAN /\ build \in {"old","target","wrong"} /\ selected \in {"old","target"}
    /\ booted \in BOOLEAN /\ eligible \in BOOLEAN /\ ready \in BOOLEAN
    /\ result \in {"none","interrupted","completed"}
    /\ badAdmission \in BOOLEAN /\ badDrain \in BOOLEAN /\ badActivation \in BOOLEAN
NoAdmissionDuringMaintenance == ~badAdmission
SafeDrain == ~badDrain
TruthfulCompletion == result = "completed" =>
    ready /\ eligible /\ schedule /\ (kind = "restart" \/ (build = "target" /\ selected = "target" /\ update = "completed"))
PreparationOpen == update = "building" => Reserved /\ ~Barrier
SafeActivation == ~badActivation
=============================================================================
