------------------------------- MODULE HookLock -------------------------------
EXTENDS Naturals
CONSTANT Fault
Actors == {1,2}
VARIABLES owner, alive, entrants, recovered, crashed
vars == <<owner,alive,entrants,recovered,crashed>>
Init ==
    /\ owner = 0 /\ alive = Actors /\ entrants = {}
    /\ recovered = FALSE /\ crashed = FALSE
Acquire(a) ==
    /\ a \in alive /\ owner = 0
    /\ owner' = a /\ entrants' = entrants \cup {a}
    /\ recovered' = (recovered \/ crashed)
    /\ UNCHANGED <<alive,crashed>>
Release(a) ==
    /\ owner = a
    /\ owner' = 0 /\ entrants' = entrants \ {a}
    /\ UNCHANGED <<alive,recovered,crashed>>
Crash(a) ==
    /\ owner = a /\ a \in alive
    /\ alive' = alive \ {a} /\ entrants' = entrants \ {a}
    /\ owner' = IF Fault = "orphan" THEN owner ELSE 0
    /\ crashed' = TRUE
    /\ UNCHANGED recovered
Next == \E a \in Actors: Acquire(a) \/ Release(a) \/ Crash(a)
Spec == Init /\ [][Next]_vars
ExclusiveOwner == entrants \subseteq {owner}
NoOrphanLock == owner = 0 \/ owner \in alive
=============================================================================
