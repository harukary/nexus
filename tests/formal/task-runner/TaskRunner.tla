----------------------------- MODULE TaskRunner -----------------------------
CONSTANT Fault
VARIABLES receipt, alive, leader, group, expired, disk, polled, task
vars == <<receipt, alive, leader, group, expired, disk, polled, task>>

Init ==
    /\ receipt = FALSE /\ alive = FALSE /\ leader = FALSE /\ group = FALSE /\ expired = FALSE
    /\ disk = "empty" /\ polled = "idle" /\ task = "queued"
Start ==
    /\ ~receipt /\ task = "queued"
    /\ receipt' = TRUE /\ alive' = TRUE /\ leader' = TRUE /\ group' = TRUE
    /\ UNCHANGED <<expired, disk, polled, task>>
RecoverStart ==
    /\ receipt /\ task = "queued"
    /\ task' = "running"
    /\ UNCHANGED <<receipt, alive, leader, group, expired, disk, polled>>
Deadline ==
    /\ alive /\ leader /\ disk = "empty" /\ ~expired
    /\ expired' = TRUE
    /\ UNCHANGED <<receipt, alive, leader, group, disk, polled, task>>
LeaderExit ==
    /\ leader /\ leader' = FALSE
    /\ UNCHANGED <<receipt, alive, group, expired, disk, polled, task>>
GroupGone ==
    /\ group /\ ~leader /\ group' = FALSE
    /\ UNCHANGED <<receipt, alive, leader, expired, disk, polled, task>>
Publish ==
    /\ alive /\ ~leader /\ disk = "empty"
    /\ disk' =
        IF ~expired THEN "success"
        ELSE IF ~group \/ Fault = "trustLeader" THEN "timeout"
        ELSE "cleanupUnconfirmed"
    /\ UNCHANGED <<receipt, alive, leader, group, expired, polled, task>>
ExitRunner ==
    /\ alive /\ alive' = FALSE
    /\ UNCHANGED <<receipt, leader, group, expired, disk, polled, task>>

ReadEmpty ==
    /\ task = "running" /\ polled = "idle" /\ disk = "empty"
    /\ polled' = "empty"
    /\ UNCHANGED <<receipt, alive, leader, group, expired, disk, task>>
Reconcile ==
    /\ task = "running"
    /\ disk # "empty" \/ (~alive /\ polled = "empty")
    /\ task' = IF Fault = "skipReread" /\ polled = "empty" /\ ~alive THEN "missing"
                ELSE IF disk # "empty" THEN disk ELSE "missing"
    /\ polled' = "idle"
    /\ UNCHANGED <<receipt, alive, leader, group, expired, disk>>

Next == Start \/ RecoverStart \/ Deadline \/ LeaderExit \/ GroupGone
     \/ Publish \/ ExitRunner \/ ReadEmpty \/ Reconcile
Spec == Init /\ [][Next]_vars
TimeoutRequiresGroupExit == disk = "timeout" => ~group
ResultBeforeMissing == task = "missing" => disk = "empty"
=============================================================================
