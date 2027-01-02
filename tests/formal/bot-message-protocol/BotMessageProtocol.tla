------------------------ MODULE BotMessageProtocol ------------------------
EXTENDS Naturals
CONSTANT Fault
VARIABLES identity, target, eligible, phase, revoked, sends, invalid, unsolicited, reply, source, tainted, laundered
vars == <<identity,target,eligible,phase,revoked,sends,invalid,unsolicited,reply,source,tainted,laundered>>

Init ==
  /\ identity = "original" /\ target = "none" /\ eligible = TRUE
  /\ phase = "absent" /\ revoked = FALSE /\ sends = 0 /\ invalid = FALSE
  /\ unsolicited = FALSE /\ reply = "none" /\ source = "none" /\ tainted = FALSE /\ laundered = FALSE

\* Sender/recipient pause, deletion, expiry, or an ineligible peer (self / cross-workspace).
BecomeIneligible ==
  /\ eligible /\ eligible' = FALSE
  /\ revoked' = (revoked \/ phase \in {"queued","claimed"})
  /\ phase' = IF phase \in {"queued","claimed"} /\ Fault # "reuse" /\ Fault # "late"
              THEN "cancelled" ELSE phase
  /\ UNCHANGED <<identity,target,sends,invalid,unsolicited,reply,source,tainted,laundered>>

\* Resuming an original active peer never clears a prior cancellation/revocation.
Resume ==
  /\ ~eligible /\ identity = "original" /\ eligible' = TRUE
  /\ UNCHANGED <<identity,target,phase,revoked,sends,invalid,unsolicited,reply,source,tainted,laundered>>

Queue ==
  /\ phase = "absent" /\ (eligible \/ Fault = "ineligible")
  /\ phase' = "queued" /\ target' = identity /\ unsolicited' = ~eligible
  /\ UNCHANGED <<identity,eligible,revoked,sends,invalid,reply,source,tainted,laundered>>

Move(fromState,toState) ==
  /\ phase = fromState /\ phase' = toState
  /\ UNCHANGED <<identity,target,eligible,revoked,sends,invalid,unsolicited,reply,source,tainted,laundered>>

Dispatch ==
  /\ phase = "claimed"
  /\ LET ok == eligible /\ target = identity /\ ~revoked
     IN /\ (ok \/ Fault = "late" \/ (Fault = "reuse" /\ revoked) \/ (Fault = "slug" /\ target # identity))
        /\ sends < 2
        /\ phase' = "dispatching" /\ sends' = sends + 1 /\ invalid' = ~ok
  /\ UNCHANGED <<identity,target,eligible,revoked,unsolicited,reply,source,tainted,laundered>>

Respond(parent) ==
  /\ phase = "accepted" /\ eligible /\ target = identity /\ reply = "none"
  /\ parent \/ (Fault = "bypass" /\ ~parent)
  /\ reply' = IF parent THEN "parent" ELSE "bypass"
  /\ UNCHANGED <<identity,target,eligible,phase,revoked,sends,invalid,unsolicited,source,tainted,laundered>>

\* A work Thread, ask or Automation records whether the turn creating or reusing it
\* was verified. Peer ancestry does not restrict it; an unverified turn taints it for good.
Inherit(verified) ==
  /\ source' = IF ~verified /\ Fault # "unverified" THEN "unknown"
               ELSE IF source = "unknown" /\ Fault # "relabel" THEN "unknown"
               ELSE "verified"
  /\ tainted' = (tainted \/ ~verified)
  /\ UNCHANGED <<identity,target,eligible,phase,revoked,sends,invalid,unsolicited,reply,laundered>>

SendFromSource ==
  /\ source = "verified" /\ eligible /\ laundered' = tainted
  /\ UNCHANGED <<identity,target,eligible,phase,revoked,sends,invalid,unsolicited,reply,source,tainted>>

\* Reuse of the public slug allocates a new persistent Bot ID. An unsent message
\* bound to the deleted ID is cancelled and never delivered to the replacement.
Recreate ==
  /\ identity = "original" /\ phase \in {"queued","claimed","cancelled"}
  /\ identity' = "replacement" /\ eligible' = TRUE
  /\ revoked' = (revoked \/ phase \in {"queued","claimed"})
  /\ phase' = IF phase \in {"queued","claimed"} /\ Fault # "slug" THEN "cancelled" ELSE phase
  /\ UNCHANGED <<target,sends,invalid,unsolicited,reply,source,tainted,laundered>>

Next == BecomeIneligible \/ Resume \/ Queue
     \/ Move("queued","claimed") \/ Move("claimed","queued")
     \/ Dispatch \/ Move("dispatching","accepted") \/ Move("dispatching","uncertain")
     \/ (Fault = "retry" /\ Move("uncertain","queued"))
     \/ (Fault = "duplicate" /\ Move("accepted","queued"))
     \/ (\E b \in BOOLEAN : Respond(b))
     \/ (\E v \in BOOLEAN : Inherit(v))
     \/ SendFromSource \/ Recreate \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars
EligiblePeerOnly == ~unsolicited
NoReplyBypass == reply # "bypass"
NoInvalidResurrection == revoked => phase = "cancelled"
NoSlugHijack == phase \in {"dispatching","accepted"} => target = identity
ValidAtDispatch == ~invalid
VerifiedCallerOnly == ~laundered
AtMostOncePerMessage == sends <= 1
=============================================================================
