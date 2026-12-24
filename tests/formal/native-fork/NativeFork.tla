------------------------------ MODULE NativeFork ------------------------------
EXTENDS Naturals
CONSTANT Fault

\* A single actor-scoped identity. A matching retry is blocked while the
\* durable attempt exists and replays the child after the commit.
\* replaces: Edit/Retry intent, whose child takes the place of the source.
VARIABLES durable, phase, effects, replayed, replaces, busy, archived, badArchive, badReplay
source == <<replaces, busy, archived, badArchive, badReplay>>
vars == <<durable, phase, effects, replayed, replaces, busy, archived, badArchive, badReplay>>

Init ==
    /\ durable = "empty" /\ phase = "idle"
    /\ effects = 0 /\ replayed = FALSE
    /\ replaces \in BOOLEAN /\ busy \in BOOLEAN /\ archived = FALSE
    /\ badArchive = FALSE /\ badReplay = FALSE
Reserve ==
    /\ phase = "idle"
    /\ durable = "empty" \/ (Fault = "retryAttempt" /\ durable = "attempt" /\ effects < 2)
    /\ durable' = "attempt" /\ phase' = "reserved"
    /\ archived' = (archived \/ (Fault = "archiveEarly" /\ replaces /\ ~busy))
    /\ UNCHANGED <<effects, replayed, replaces, busy, badArchive, badReplay>>
NativeEffect ==
    /\ phase = "reserved" /\ effects < 2
    /\ durable = "attempt"
    /\ effects' = effects + 1 /\ phase' = "native"
    /\ UNCHANGED <<durable, replayed, source>>
\* createFork commits the child, its receipt and the source Archive together.
\* An explicit Fork, or unfinished source work, keeps the source.
ArchiveSource ==
    /\ archived' = (archived \/ (replaces /\ (~busy \/ Fault = "archiveBusy"))
                             \/ Fault = "archiveExplicitFork")
    /\ badArchive' = (badArchive \/ (~archived /\ archived' /\ busy))
    /\ UNCHANGED <<replaces, busy, badReplay>>
PersistChild ==
    /\ phase = "native" /\ durable = "attempt"
    /\ durable' = "committed" /\ phase' = "idle"
    /\ ArchiveSource
    /\ UNCHANGED <<effects, replayed>>
LoseCall ==
    /\ phase # "idle"
    /\ phase' = "idle"
    /\ UNCHANGED <<durable, effects, replayed, source>>
Replay ==
    /\ durable = "committed" /\ ~replayed
    /\ replayed' = TRUE
    /\ archived' = (archived \/ (Fault = "repeatArchive" /\ replaces))
    /\ badReplay' = (badReplay \/ archived' # archived)
    /\ UNCHANGED <<durable, phase, effects, replaces, busy, badArchive>>
Handoff ==
    /\ phase = "idle"
    /\ durable = "empty" \/ (Fault = "fallbackAttempt" /\ durable = "attempt")
    /\ durable' = IF durable = "empty" THEN "handoff" ELSE "unsafeHandoff"
    /\ ArchiveSource
    /\ UNCHANGED <<phase, effects, replayed>>
SourceWork ==
    /\ ~archived /\ busy' = ~busy
    /\ UNCHANGED <<durable, phase, effects, replayed, replaces, archived, badArchive, badReplay>>
Restore ==
    /\ archived /\ archived' = FALSE
    /\ UNCHANGED <<durable, phase, effects, replayed, replaces, busy, badArchive, badReplay>>

Next == Reserve \/ NativeEffect \/ PersistChild \/ LoseCall \/ Replay \/ Handoff \/ SourceWork \/ Restore
Spec == Init /\ [][Next]_vars

AtMostOneNativeFork == effects <= 1
ChildRequiresNativeEvidence == durable = "committed" => effects = 1
NoFallbackFromAttempt == durable # "unsafeHandoff"
ReplayRequiresReceipt == replayed => durable = "committed"
ArchiveRequiresChild == archived => durable \in {"committed", "handoff"}
ExplicitForkKeepsSource == archived => replaces
UnfinishedWorkKeepsSource == ~badArchive
ReplayKeepsRestoredSource == ~badReplay
=============================================================================
