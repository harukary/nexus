---------------------------- MODULE ClientSync ----------------------------
EXTENDS Naturals, TLC
CONSTANT Fault
Data == [closed : BOOLEAN, s : 0..2, q : 0..2]
Zero == [closed |-> FALSE,s |-> 0,q |-> 0]
EmptyResponse == [data |-> Zero, kind |-> "none", identity |-> "same"]
EmptyBasis == [closed |-> FALSE,s |-> 3,q |-> 0]
VARIABLES server, cache, pending, basis, regressed, wrongThread, staleReset
vars == <<server,cache,pending,basis,regressed,wrongThread,staleReset>>
Init ==
    /\ server = Zero /\ cache = Zero /\ pending = EmptyResponse /\ basis = EmptyBasis
    /\ regressed = FALSE /\ wrongThread = FALSE /\ staleReset = FALSE

Advance ==
    /\ server.s < 2
    /\ server' = [server EXCEPT !.s = @ + 1]
    /\ UNCHANGED <<cache,pending,basis,regressed,wrongThread,staleReset>>
CloseThread ==
    /\ ~server.closed /\ server.s < 2
    /\ server' = [server EXCEPT !.closed = TRUE, !.s = @ + 1]
    /\ UNCHANGED <<cache,pending,basis,regressed,wrongThread,staleReset>>
QueueChange ==
    /\ server.q < 2
    /\ server' = [server EXCEPT !.q = @ + 1]
    /\ UNCHANGED <<cache,pending,basis,regressed,wrongThread,staleReset>>

Response(k,id) == [data |-> server, kind |-> k, identity |-> id]
Capture(k,id) ==
    /\ pending = EmptyResponse /\ pending' = Response(k,id)
    /\ UNCHANGED <<server,cache,basis,regressed,wrongThread,staleReset>>

QueueMerge(a,b) == IF b >= a THEN b ELSE a
Merge(r) ==
    IF r.identity # "same" THEN cache
    ELSE IF Fault = "overwrite" THEN r.data
    ELSE IF r.data.s < cache.s THEN
         [cache EXCEPT !.q = QueueMerge(@,r.data.q)]
    ELSE [r.data EXCEPT !.q = QueueMerge(cache.q,@)]

Regression(next) == (cache.closed /\ ~next.closed) \/ next.s < cache.s \/ next.q < cache.q
Fresh(k) ==
    /\ cache' = Merge(Response(k,"same"))
    /\ regressed' = (regressed \/ Regression(cache'))
    /\ UNCHANGED <<server,pending,basis,wrongThread,staleReset>>
Deliver ==
    /\ pending # EmptyResponse
    /\ cache' = Merge(pending) /\ pending' = EmptyResponse
    /\ regressed' = (regressed \/ Regression(cache'))
    /\ wrongThread' = (wrongThread \/ (pending.identity # "same" /\ cache' # cache))
    /\ UNCHANGED <<server,basis,staleReset>>
MutationResponse ==
    /\ cache' = [cache EXCEPT !.q = QueueMerge(@,server.q)]
    /\ UNCHANGED <<server,pending,basis,regressed,wrongThread,staleReset>>

CaptureResetBasis ==
    /\ basis = EmptyBasis /\ basis' = cache
    /\ UNCHANGED <<server,cache,pending,regressed,wrongThread,staleReset>>
\* Reset-required is tied to the request's cached basis. The actual reset and
\* authoritative re-fetch are represented as one abstract replacement.
DeliverResetRequired ==
    /\ basis # EmptyBasis
    /\ cache' = IF basis = cache \/ Fault = "staleReset" THEN server ELSE cache
    /\ staleReset' = (staleReset \/ (basis # cache /\ Fault = "staleReset"))
    /\ regressed' = (regressed \/ Regression(cache'))
    /\ basis' = EmptyBasis
    /\ UNCHANGED <<server,pending,wrongThread>>

Next == Advance \/ CloseThread \/ QueueChange \/ Deliver \/ MutationResponse
     \/ CaptureResetBasis \/ DeliverResetRequired
     \/ (\E k \in {"snapshot","delta"}: Fresh(k))
     \/ (\E k \in {"snapshot","delta"}, id \in {"same","other"}: Capture(k,id))
Spec == Init /\ [][Next]_vars
TypeOK ==
    /\ server \in Data /\ cache \in Data
    /\ pending \in {EmptyResponse} \cup [data : Data, kind : {"snapshot","delta"}, identity : {"same","other"}]
    /\ basis \in {EmptyBasis} \cup Data
    /\ regressed \in BOOLEAN /\ wrongThread \in BOOLEAN /\ staleReset \in BOOLEAN
MonotonicCache == ~regressed
ThreadIsolation == ~wrongThread
NoStaleCursorReset == ~staleReset
NoInventedRevision == (cache.closed => server.closed) /\ cache.s <= server.s /\ cache.q <= server.q

=============================================================================
