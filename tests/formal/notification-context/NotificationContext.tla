-------------------------- MODULE NotificationContext --------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Fault
Scopes == 1..2
NoRow == [owner |-> 0, detail |-> FALSE, permitted |-> FALSE]
NoPacket == [owner |-> 0, detail |-> FALSE]
Packets == [owner : Scopes, detail : BOOLEAN]
Kinds == {"none","minimal","detailed"}
VARIABLES scope, enabled, row, captured, flight, network, accepted, first, badSend
vars == <<scope,enabled,row,captured,flight,network,accepted,first,badSend>>

Init ==
    /\ scope=1 /\ enabled=FALSE /\ row=NoRow /\ captured={}
    /\ flight=NoPacket /\ network={}
    /\ accepted=[s \in Scopes |-> "none"] /\ first=accepted /\ badSend=FALSE

Capture ==
    /\ scope \notin captured /\ row=NoRow
    /\ row'=[owner |-> scope, detail |-> enabled, permitted |-> enabled]
    /\ captured'=captured \cup {scope}
    /\ UNCHANGED <<scope,enabled,flight,network,accepted,first,badSend>>

Enable ==
    /\ ~enabled /\ enabled'=TRUE
    /\ row'=IF Fault="backfill" /\ row#NoRow
            THEN [row EXCEPT !.detail=TRUE] ELSE row
    /\ UNCHANGED <<scope,captured,flight,network,accepted,first,badSend>>

\* A confirmed opt-out stops/awaits the local sender and atomically scrubs
\* pending snapshots. Packets already transmitted may still be admitted.
Disable ==
    /\ enabled /\ enabled'=FALSE /\ flight'=NoPacket
    /\ row'=IF row=NoRow THEN NoRow
       ELSE [row EXCEPT !.permitted=FALSE,
             !.detail=IF Fault="retainNames" THEN @ ELSE FALSE]
    /\ UNCHANGED <<scope,captured,network,accepted,first,badSend>>

Rotate ==
    /\ scope=1 /\ scope'=2 /\ enabled'=FALSE /\ flight'=NoPacket
    /\ row'=IF Fault="retainEnrollment" THEN row ELSE NoRow
    /\ UNCHANGED <<captured,network,accepted,first,badSend>>

Transmit ==
    /\ flight=NoPacket /\ row#NoRow /\ row.owner=scope
    /\ LET p == [owner |-> scope, detail |-> (enabled /\ row.detail)] IN
       /\ flight'=p /\ network'=network \cup {p}
       /\ badSend'=badSend \/ (p.detail /\ (~enabled \/ ~row.permitted))
    /\ UNCHANGED <<scope,enabled,row,captured,accepted,first>>

\* A stop/unknown response leaves the durable outbox and can leave a packet
\* in the network. A later retry uses the current (possibly scrubbed) row.
LoseResponse ==
    /\ flight#NoPacket /\ flight'=NoPacket
    /\ UNCHANGED <<scope,enabled,row,captured,network,accepted,first,badSend>>

Accept(p) ==
    /\ p \in network /\ p.owner=scope
    /\ accepted[p.owner]="none" \/ Fault="rewriteSnapshot"
    /\ LET kind == IF p.detail THEN "detailed" ELSE "minimal" IN
       /\ accepted'=[accepted EXCEPT ![p.owner]=kind]
       /\ first'=IF first[p.owner]="none" THEN [first EXCEPT ![p.owner]=kind] ELSE first
    /\ UNCHANGED <<scope,enabled,row,captured,flight,network,badSend>>

Acknowledge ==
    /\ flight#NoPacket /\ accepted[flight.owner]#"none"
    /\ flight'=NoPacket /\ row'=NoRow
    /\ UNCHANGED <<scope,enabled,captured,network,accepted,first,badSend>>

Next == Capture \/ Enable \/ Disable \/ Rotate \/ Transmit \/ LoseResponse
        \/ Acknowledge \/ (\E p \in Packets: Accept(p))
Spec == Init /\ [][Next]_vars

TypeOK ==
    /\ scope \in Scopes /\ enabled \in BOOLEAN
    /\ row \in {NoRow} \cup [owner : Scopes, detail : BOOLEAN, permitted : BOOLEAN]
    /\ captured \subseteq Scopes /\ flight \in {NoPacket} \cup Packets
    /\ network \subseteq Packets
    /\ accepted \in [Scopes -> Kinds] /\ first \in [Scopes -> Kinds]
    /\ badSend \in BOOLEAN
NoBackfill == row.detail => row.permitted
OffQueueScrubbed == ~enabled => ~row.detail
ScopeIsolation == row=NoRow \/ row.owner=scope
AllowedTransmission == ~badSend
FirstAcceptedImmutable == accepted=first

=============================================================================
