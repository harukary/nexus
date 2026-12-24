------------------------------- MODULE FreshThread -------------------------------
EXTENDS Naturals
CONSTANT Fault
\* pins: which of the source and its child hold the Pin. wasPinned and moved
\* record the source Pin and the Archive outcome of the creation decision.
VARIABLES revision, busy, archived, children, receipt, inherited, badArchive, badReplay, pins, wasPinned, moved
vars == <<revision,busy,archived,children,receipt,inherited,badArchive,badReplay,pins,wasPinned,moved>>
Init ==
    /\ revision = 0 /\ busy \in BOOLEAN /\ archived = FALSE
    /\ children = 0 /\ receipt = FALSE /\ inherited = FALSE
    /\ badArchive = FALSE /\ badReplay = FALSE
    /\ pins \in {{},{"source"}} /\ wasPinned = FALSE /\ moved = FALSE
\* An attribute edit advances the revision and may toggle the source Pin.
\* Explicit Pin changes after the creation are outside this slice.
Edit ==
    /\ revision = 0 /\ revision' = 1
    /\ IF receipt THEN pins' = pins ELSE pins' \in {{},{"source"}}
    /\ UNCHANGED <<busy,archived,children,receipt,inherited,badArchive,badReplay,wasPinned,moved>>
Work ==
    /\ ~archived /\ busy' = ~busy
    /\ UNCHANGED <<revision,archived,children,receipt,inherited,badArchive,badReplay,pins,wasPinned,moved>>
Restore ==
    /\ archived /\ archived' = FALSE
    /\ UNCHANGED <<revision,busy,children,receipt,inherited,badArchive,badReplay,pins,wasPinned,moved>>
SafeArchive == ~busy /\ revision = 0
\* The Pin moves in the same transaction, only when this creation archived the
\* source. A blocked Archive leaves the source and its Pin as they were.
MovedPins(archives) ==
    IF "source" \notin pins THEN pins
    ELSE IF archives THEN CASE Fault = "copyPin" -> {"source","child"}
                            [] Fault = "dropPin" -> {}
                            [] OTHER -> {"child"}
    ELSE IF Fault = "movePinAlways" THEN {"child"} ELSE pins
Create ==
    /\ ~receipt
    /\ children' = 1 /\ receipt' = TRUE
    /\ inherited' = (Fault = "inherit")
    /\ archived' = (archived \/ SafeArchive \/ Fault = "forceArchive")
    /\ badArchive' = (~archived /\ archived' /\ ~SafeArchive)
    /\ moved' = (~archived /\ archived')
    /\ wasPinned' = ("source" \in pins)
    /\ pins' = MovedPins(moved')
    /\ UNCHANGED <<revision,busy,badReplay>>
\* Lost responses and reconnect replay the original durable creation identity.
\* A previously successful receipt must not run the archive decision again.
Replay ==
    /\ receipt
    /\ children' = IF Fault = "duplicate" THEN 2 ELSE children
    /\ archived' = IF Fault = "repeatArchive" THEN TRUE ELSE archived
    /\ badReplay' = (badReplay \/ archived' # archived)
    /\ UNCHANGED <<revision,busy,receipt,inherited,badArchive,pins,wasPinned,moved>>
Next == Edit \/ Work \/ Restore \/ Create \/ Replay
Spec == Init /\ [][Next]_vars
OneChild == children <= 1
Independent == ~inherited
OrdinaryArchive == ~badArchive
ReceiptOnlyReplay == ~badReplay
AtomicReceipt == receipt <=> children > 0
SinglePin == pins # {"source","child"}
PinRetained == (receipt /\ wasPinned) => pins # {}
PinMovesOnlyWithArchive == "child" \in pins => (moved /\ wasPinned)
=============================================================================
