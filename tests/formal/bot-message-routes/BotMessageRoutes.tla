------------------------- MODULE BotMessageRoutes -------------------------
EXTENDS Naturals
CONSTANT Fault
VARIABLES rev, doc, locked, proposal, live, audit
vars == <<rev, doc, locked, proposal, live, audit>>
\* Two directions, A -> B and B -> A. Each edit proposes one complete replacement.
Pairs == {"AB", "BA"}
Origins == {"human", "peer", "automatic", "unknown"}
Empty == [origin |-> "none", base |-> 0, desired |-> {}]
Init ==
  /\ rev = 0 /\ doc = {} /\ locked = FALSE /\ proposal = Empty /\ live = TRUE
  /\ audit = [source |-> "operator", authorized |-> TRUE, expected |-> 0,
              result |-> {}, oldLock |-> FALSE, prior |-> 0]

Propose(source, target) ==
  /\ live /\ proposal = Empty /\ rev < 3
  /\ source = "human" \/ Fault = source
  /\ proposal' = [origin |-> source, base |-> rev, desired |-> target]
  /\ UNCHANGED <<rev, doc, locked, live, audit>>

Expire ==
  /\ live /\ live' = FALSE
  /\ UNCHANGED <<rev, doc, locked, proposal, audit>>

Operator(stop) ==
  /\ rev < 3
  /\ locked' = stop /\ doc' = IF stop THEN {"BA"} ELSE Pairs
  /\ rev' = rev + 1
  /\ audit' = [source |-> "operator", authorized |-> TRUE, expected |-> rev + 1,
               result |-> doc', oldLock |-> locked, prior |-> rev]
  /\ UNCHANGED <<proposal, live>>

Apply(approved) ==
  /\ proposal # Empty /\ rev < 3
  /\ (approved /\ live) \/ (Fault = "unbound" /\ live) \/ (Fault = "expired" /\ approved)
  /\ proposal.base = rev \/ Fault = "stale"
  /\ ~locked \/ "AB" \notin proposal.desired \/ Fault = "omitDeny"
  /\ doc' = IF Fault = "partial" THEN proposal.desired \cap {"AB"} ELSE proposal.desired
  /\ rev' = rev + 1
  /\ audit' = [source |-> proposal.origin, authorized |-> approved /\ live,
               expected |-> proposal.base + 1, result |-> proposal.desired,
               oldLock |-> locked, prior |-> rev]
  /\ proposal' = Empty
  /\ UNCHANGED <<live, locked>>

Next == (\E o \in Origins, d \in SUBSET Pairs : Propose(o,d))
     \/ Expire \/ (\E b \in BOOLEAN : Operator(b) \/ Apply(b)) \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars

NoAutonomousRouteMutation == audit.source \notin {"automatic","unknown","peer"}
NoPeerGrantedPermission == proposal = Empty \/ proposal.origin # "peer"
OperatorAuthorizationBound == audit.authorized
OperatorDenyDominates == audit.source # "operator" /\ audit.oldLock => locked /\ "AB" \notin doc
AtomicRouteReplace == audit.result = doc
RevisionMonotonic == rev = audit.expected /\ (rev = 0 \/ rev = audit.prior + 1)
=============================================================================
