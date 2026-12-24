------------------------ MODULE LegacyContextMigration ------------------------
EXTENDS Naturals
CONSTANT Fault
VARIABLES legacy, state, migrated
vars == <<legacy,state,migrated>>
Init ==
    /\ legacy \in [receipt:{"none","accepted","uncertain"}, historical:BOOLEAN,
                  terminal:BOOLEAN, notification:{"pending","done","claimed"},
                  goal:{"waiting","active","paused","complete","cancelled"},
                  detached:BOOLEAN,sibling:BOOLEAN,queue:{"queued","dispatching","failed","uncertain","accepted","removed"},
                  oldQueue:BOOLEAN,history:{{0,1},{0,1,2}}]
    /\ state = [notification |-> legacy.notification, goal |-> legacy.goal,
                 queue |-> legacy.queue, history |-> legacy.history]
    /\ migrated = FALSE
RetireTask == legacy.receipt = "uncertain" /\ legacy.historical /\ legacy.terminal /\ legacy.notification # "done"
PauseGoal == legacy.goal = "waiting" /\ legacy.detached /\ ~legacy.sibling
RetireQueue == legacy.oldQueue /\ legacy.queue \in {"queued","dispatching","failed","uncertain"}
Migrate ==
    /\ ~migrated
    /\ migrated' = TRUE
    /\ state' = [notification |-> IF RetireTask /\ Fault # "skipTask" THEN "abandoned" ELSE legacy.notification,
                 goal |-> IF PauseGoal /\ Fault # "skipGoal" THEN "paused" ELSE legacy.goal,
                 queue |-> IF RetireQueue THEN "removed" ELSE legacy.queue,
                 history |-> legacy.history]
    /\ UNCHANGED legacy
Next == Migrate
Spec == Init /\ [][Next]_vars
ObsoleteTaskSettled == migrated => state.notification = (IF RetireTask THEN "abandoned" ELSE legacy.notification)
NoStrandedWait == migrated => state.goal = (IF PauseGoal THEN "paused" ELSE legacy.goal)
QueueDisposition == migrated => state.queue = (IF RetireQueue THEN "removed" ELSE legacy.queue)
HistoryPreserved == state.history = legacy.history
=============================================================================
