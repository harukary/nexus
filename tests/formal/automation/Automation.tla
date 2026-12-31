---------------------------- MODULE Automation ----------------------------
EXTENDS Naturals, Sequences, FiniteSets

\* One definition, two distinct committed Automation events, one edit and one
\* irreversible execution closure. Native action admission is the durable
\* dispatching boundary, not proof of the subsequent external effect.
CONSTANTS UnsafeAncestry, UnsafeBurstQueue
Events == {"e1", "e2"}
VARIABLES enabled, defRev, closed, archived, order, ancestry,
          eventRev, run, receipt, effects, active, invalid
vars == <<enabled, defRev, closed, archived, order, ancestry,
          eventRev, run, receipt, effects, active, invalid>>
Pending == {"preparing","dispatching"}
HeadQueued == SelectSeq(order,LAMBDA i: run[i] = "queued")
Idle == /\ \A i \in Events: run[i] \notin Pending
        /\ active = "none"

Init ==
    /\ enabled = TRUE /\ defRev = 0 /\ closed = FALSE /\ archived = FALSE
    /\ order = <<>>
    /\ ancestry = [i \in Events |-> "unknown"]
    /\ eventRev = [i \in Events |-> 0]
    /\ run = [i \in Events |-> "none"]
    /\ receipt = [i \in Events |-> "none"] /\ effects = [i \in Events |-> 0]
    /\ active = "none" /\ invalid = FALSE

Commit(i,origin) ==
    /\ run[i] = "none" /\ ~archived /\ ~closed
    /\ order' = Append(order,i)
    /\ ancestry' = [ancestry EXCEPT ![i] = origin]
    /\ eventRev' = [eventRev EXCEPT ![i] = defRev]
    /\ run' = [run EXCEPT ![i] =
         IF enabled /\ (origin = "human" \/ UnsafeAncestry)
         THEN "queued" ELSE "filtered"]
    /\ UNCHANGED <<enabled, defRev, closed, archived, receipt, effects,
                   active, invalid>>

Claim ==
    /\ enabled /\ Idle /\ Len(HeadQueued) > 0
    /\ LET i == Head(HeadQueued) IN
        /\ eventRev[i] = defRev
        /\ run' = [run EXCEPT ![i] = "preparing"]
    /\ UNCHANGED <<enabled, defRev, closed, archived, order, ancestry,
                   eventRev, receipt, effects, active, invalid>>

SourceCurrent(i) == ~closed /\ ~archived
Admit(i) ==
    /\ run[i] = "preparing" /\ SourceCurrent(i)
    /\ run' = [run EXCEPT ![i] = "dispatching"]
    /\ invalid' = (invalid \/ ancestry[i] # "human" \/ eventRev[i] # defRev \/ ~SourceCurrent(i))
    /\ UNCHANGED <<enabled, defRev, closed, archived, order, ancestry,
                   eventRev, receipt, effects, active>>

Skip(i) ==
    /\ run[i] = "preparing"
    /\ run' = [run EXCEPT ![i] = "skipped"]
    /\ UNCHANGED <<enabled, defRev, closed, archived, order, ancestry,
                   eventRev, receipt, effects, active, invalid>>

\* A burst detected during preparation pauses only this definition. The
\* threshold may have been reached by starts before the two modeled events.
BurstPause(i) ==
    /\ run[i] = "preparing" /\ SourceCurrent(i)
    /\ enabled' = FALSE
    /\ run' = [j \in Events |->
         IF j = i \/ (run[j] = "queued" /\ ~UnsafeBurstQueue) THEN "skipped" ELSE run[j]]
    /\ UNCHANGED <<defRev, closed, archived, order, ancestry,
                   eventRev, receipt, effects, active, invalid>>

NativeAccepted(i) ==
    /\ run[i] = "dispatching" /\ receipt[i] = "none"
    /\ receipt' = [receipt EXCEPT ![i] = "accepted"]
    /\ effects' = [effects EXCEPT ![i] = @ + 1]
    /\ active' = i
    /\ UNCHANGED <<enabled, defRev, closed, archived, order, ancestry,
                   eventRev, run, invalid>>

NativeUncertain(i) ==
    /\ run[i] = "dispatching" /\ receipt[i] = "none"
    /\ receipt' = [receipt EXCEPT ![i] = "uncertain"]
    /\ effects' = [effects EXCEPT ![i] = 1]
    /\ UNCHANGED <<enabled, defRev, closed, archived, order, ancestry,
                   eventRev, run, active, invalid>>

Finalize(i,proposed) ==
    /\ run[i] = "dispatching"
    /\ proposed \in {"failed","uncertain"} \/ (proposed = "accepted" /\ receipt[i] = "accepted")
    /\ LET outcome == IF receipt[i] = "accepted" THEN "accepted"
                      ELSE IF receipt[i] = "uncertain" THEN "uncertain" ELSE proposed
       IN /\ enabled' = IF outcome = "uncertain" THEN FALSE ELSE enabled
          /\ run' = [j \in Events |->
               IF j = i THEN outcome
               ELSE IF outcome = "uncertain" /\ run[j] = "queued" THEN "skipped" ELSE run[j]]
    /\ UNCHANGED <<defRev, closed, archived, order, ancestry,
                   eventRev, receipt, effects, active, invalid>>

Recover(i) ==
    /\ run[i] \in Pending
    /\ enabled' = FALSE
    /\ run' = [j \in Events |->
           IF j = i THEN
             IF receipt[j] = "accepted" THEN "accepted"
             ELSE IF run[j] = "dispatching" THEN "uncertain" ELSE "interrupted"
           ELSE IF run[j] = "queued" THEN "skipped" ELSE run[j]]
    /\ UNCHANGED <<defRev, closed, archived, order, ancestry,
                   eventRev, receipt, effects, active, invalid>>

NativeDone ==
    /\ active # "none" /\ active' = "none"
    /\ UNCHANGED <<enabled, defRev, closed, archived, order, ancestry,
                   eventRev, run, receipt, effects, invalid>>

Disable ==
    /\ enabled /\ \A i \in Events: run[i] \notin Pending
    /\ enabled' = FALSE
    /\ run' = [i \in Events |-> IF run[i] = "queued" THEN "skipped" ELSE run[i]]
    /\ UNCHANGED <<defRev, closed, archived, order, ancestry,
                   eventRev, receipt, effects, active, invalid>>

Enable ==
    /\ ~enabled /\ enabled' = TRUE
    /\ UNCHANGED <<defRev, closed, archived, order, ancestry,
                   eventRev, run, receipt, effects, active, invalid>>

Edit ==
    /\ defRev = 0 /\ \A i \in Events: run[i] \notin Pending
    /\ defRev' = 1
    /\ run' = [i \in Events |-> IF run[i] = "queued" THEN "skipped" ELSE run[i]]
    /\ UNCHANGED <<enabled, closed, archived, order, ancestry,
                   eventRev, receipt, effects, active, invalid>>

Close ==
    /\ ~closed /\ Idle
    /\ closed' = TRUE /\ archived' = TRUE
    /\ run' = [i \in Events |-> IF run[i] = "queued" THEN "skipped" ELSE run[i]]
    /\ UNCHANGED <<enabled, defRev, order, ancestry,
                   eventRev, receipt, effects, active, invalid>>
Restore ==
    /\ archived /\ archived' = FALSE
    /\ UNCHANGED <<enabled,defRev,closed,order,ancestry,eventRev,run,receipt,effects,active,invalid>>

Archive ==
    /\ ~archived /\ archived' = TRUE
    /\ UNCHANGED <<enabled, defRev, closed, order, ancestry,
                   eventRev, run, receipt, effects, active, invalid>>

Next == Claim \/ NativeDone \/ Disable \/ Enable \/ Edit \/ Close \/ Archive \/ Restore
     \/ (\E i \in Events: Admit(i) \/ Skip(i) \/ BurstPause(i) \/ NativeAccepted(i)
                           \/ NativeUncertain(i) \/ Recover(i)
                           \/ (\E proposed \in {"accepted","failed","uncertain"}: Finalize(i,proposed)))
     \/ (\E i \in Events, origin \in {"human","automation"}: Commit(i,origin))
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ enabled \in BOOLEAN /\ defRev \in 0..1 /\ closed \in BOOLEAN
    /\ archived \in BOOLEAN /\ Len(order) <= 2
    /\ ancestry \in [Events -> {"unknown","human","automation"}]
    /\ eventRev \in [Events -> 0..1]
    /\ run \in [Events -> {"none","filtered","queued","preparing","dispatching",
                           "accepted","failed","skipped","uncertain","interrupted"}]
    /\ receipt \in [Events -> {"none","accepted","uncertain"}]
    /\ effects \in [Events -> 0..2]
    /\ active \in Events \cup {"none"} /\ invalid \in BOOLEAN
NoRecursiveDispatch == ~invalid
OneRunAtATime == Cardinality({i \in Events: run[i] \in Pending}) <= 1
AtMostOnce == \A i \in Events: effects[i] <= 1
AcceptedEvidence == \A i \in Events:
    /\ run[i] = "accepted" => receipt[i] = "accepted"
    /\ (receipt[i] = "accepted" /\ run[i] \notin Pending) => run[i] = "accepted"
FIFO == IF Len(order) = 2 THEN (run[order[1]] = "queued" => run[order[2]] \notin Pending) ELSE TRUE
SkippedWithoutDispatch == \A i \in Events: run[i] = "skipped" => effects[i] = 0 /\ receipt[i] = "none"
NoStaleQueue == \A i \in Events: run[i] = "queued" => enabled /\ ~closed /\ eventRev[i] = defRev

=============================================================================
