---------------------------- MODULE RecoveryFork ----------------------------
EXTENDS Naturals
CONSTANT Fault
VARIABLES native, inflight, unbound, closed, archived, child, copied, inherited, badFork, badDispatch, effects
vars == <<native,inflight,unbound,closed,archived,child,copied,inherited,badFork,badDispatch,effects>>
Init ==
    /\ native \in {"idle","running","missing","unobservable"}
    /\ inflight \in BOOLEAN /\ unbound \in BOOLEAN
    /\ closed = FALSE /\ archived = FALSE /\ child = FALSE
    /\ copied = {} /\ inherited = FALSE /\ badFork = FALSE /\ badDispatch = FALSE /\ effects = 0
SafeShared == native \in {"idle","missing"} /\ ~inflight /\ ~unbound
Observe ==
    /\ native' \in {"idle","running","missing","unobservable"}
    /\ UNCHANGED <<inflight,unbound,closed,archived,child,copied,inherited,badFork,badDispatch,effects>>
Finish ==
    /\ inflight /\ inflight' = FALSE
    /\ UNCHANGED <<native,unbound,closed,archived,child,copied,inherited,badFork,badDispatch,effects>>
Fork(isolated) ==
    /\ ~child
    /\ isolated \/ SafeShared \/ Fault = "ignoreIsolation"
    /\ child' = TRUE
    /\ copied' = IF Fault = "copyUncertain" THEN {"confirmed","uncertain"} ELSE {"confirmed"}
    /\ inherited' = (Fault = "inheritOwner")
    /\ badFork' = ~(isolated \/ SafeShared)
    /\ UNCHANGED <<native,inflight,unbound,closed,archived,badDispatch,effects>>
Close ==
    /\ ~closed /\ ~inflight /\ native \in {"idle","missing"}
    /\ closed' = TRUE /\ archived' = TRUE
    /\ UNCHANGED <<native,inflight,unbound,child,copied,inherited,badFork,badDispatch,effects>>
Restore ==
    /\ archived /\ archived' = FALSE
    /\ UNCHANGED <<native,inflight,unbound,closed,child,copied,inherited,badFork,badDispatch,effects>>
Dispatch ==
    /\ closed /\ ~archived /\ Fault = "restoreAuthority" /\ effects = 0
    /\ effects' = 1 /\ badDispatch' = TRUE
    /\ UNCHANGED <<native,inflight,unbound,closed,archived,child,copied,inherited,badFork>>
Next == Observe \/ Finish \/ (\E isolated \in BOOLEAN: Fork(isolated)) \/ Close \/ Restore \/ Dispatch
Spec == Init /\ [][Next]_vars
SafeFork == ~badFork
ConfirmedHistory == copied \subseteq {"confirmed"}
IndependentChild == ~inherited
NoClosedDispatch == ~badDispatch /\ effects = 0
=============================================================================
