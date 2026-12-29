------------------------ MODULE BotMessageProtocol ------------------------
EXTENDS Naturals
CONSTANT Fault
VARIABLES identity, grant, phase, allowed, revoked, sends, invalid, unsolicited, reply, reverseDeny, cause, forwarded, restricted
vars == <<identity,grant,phase,allowed,revoked,sends,invalid,unsolicited,reply,reverseDeny,cause,forwarded,restricted>>
Init ==
  /\ identity = "original" /\ grant = "none"
  /\ phase = "absent" /\ allowed = FALSE /\ revoked = FALSE /\ sends = 0 /\ invalid = FALSE
  /\ unsolicited = FALSE /\ reply = "none" /\ reverseDeny = FALSE /\ cause = "normal" /\ forwarded = FALSE /\ restricted = FALSE

Allow ==
  /\ ~allowed /\ allowed' = TRUE /\ grant' = identity
  /\ UNCHANGED <<phase,revoked,sends,invalid,unsolicited,reply,reverseDeny,cause,forwarded,restricted>>

\* Disabling, expiration or replacing the persistent identity.
Revoke ==
  /\ allowed /\ allowed' = FALSE
  /\ revoked' = (revoked \/ phase \in {"queued","claimed"})
  /\ phase' = IF phase \in {"queued","claimed"} /\ Fault # "reuse" /\ Fault # "late"
              THEN "cancelled" ELSE phase
  /\ UNCHANGED <<sends,invalid,unsolicited,reply,reverseDeny,cause,forwarded,restricted>>

Queue ==
  /\ phase = "absent" /\ (allowed \/ Fault = "default")
  /\ phase' = "queued" /\ unsolicited' = ~allowed
  /\ UNCHANGED <<allowed,revoked,sends,invalid,reply,reverseDeny,cause,forwarded,restricted>>

Move(fromState,toState) ==
  /\ phase = fromState /\ phase' = toState
  /\ UNCHANGED <<allowed,revoked,sends,invalid,unsolicited,reply,reverseDeny,cause,forwarded,restricted>>

Dispatch ==
  /\ phase = "claimed" /\ (allowed \/ Fault = "late") /\ sends < 2
  /\ phase' = "dispatching" /\ sends' = sends + 1 /\ invalid' = ~allowed
  /\ UNCHANGED <<allowed,revoked,unsolicited,reply,reverseDeny,cause,forwarded,restricted>>

DenyReverse ==
  /\ ~reverseDeny /\ reverseDeny' = TRUE
  /\ UNCHANGED <<phase,allowed,revoked,sends,invalid,unsolicited,reply,cause,forwarded,restricted>>

Respond(parent) ==
  /\ phase = "accepted" /\ allowed /\ reply = "none"
  /\ (parent /\ ~reverseDeny) \/ (Fault = "bypass" /\ ~parent) \/ (Fault = "reverse" /\ parent)
  /\ reply' = IF parent /\ ~reverseDeny THEN "parent" ELSE "bypass"
  /\ UNCHANGED <<phase,allowed,revoked,sends,invalid,unsolicited,reverseDeny,cause,forwarded,restricted>>

Derive(nextCause) ==
  /\ phase = "accepted" /\ cause = "normal" /\ cause' = nextCause
  /\ restricted' = (Fault # nextCause)
  /\ UNCHANGED <<phase,allowed,revoked,sends,invalid,unsolicited,reply,reverseDeny,forwarded>>

Forward ==
  /\ cause # "normal" /\ allowed /\ ~restricted /\ forwarded' = TRUE
  /\ UNCHANGED <<phase,allowed,revoked,sends,invalid,unsolicited,reply,reverseDeny,cause,restricted>>

Ordinary == Revoke \/ Queue \/ Move("queued","claimed") \/ Move("claimed","queued")
     \/ Dispatch \/ Move("dispatching","accepted") \/ Move("dispatching","uncertain")
     \/ (Fault = "retry" /\ Move("uncertain","queued"))
     \/ (Fault = "duplicate" /\ Move("accepted","queued"))
     \/ DenyReverse \/ (\E b \in BOOLEAN : Respond(b))
     \/ (\E c \in {"work","mixed","automation","peer","reply","unknown"} : Derive(c))
     \/ Forward \/ UNCHANGED vars
\* Reuse of the public slug allocates a new ID. No old permission may
\* become effective on it, even before a first message has been sent.
Recreate ==
  /\ identity = "original" /\ allowed /\ phase = "absent"
  /\ identity' = "replacement" /\ UNCHANGED grant
  /\ allowed' = (Fault = "slug")
  /\ UNCHANGED <<phase,revoked,sends,invalid,unsolicited,reply,reverseDeny,cause,forwarded,restricted>>

Next == (Ordinary /\ UNCHANGED <<identity,grant>>) \/ (Allow /\ UNCHANGED identity) \/ Recreate
Spec == Init /\ [][Next]_vars
DefaultDeny == ~unsolicited
NoReplyBypass == reply # "bypass"
NoPermissionResurrection == allowed => grant = identity /\ (~revoked \/ phase = "cancelled")
AuthorizedAtDispatch == ~invalid
BoundedCausalChain == ~forwarded
AtMostOncePerMessage == sends <= 1
=============================================================================
