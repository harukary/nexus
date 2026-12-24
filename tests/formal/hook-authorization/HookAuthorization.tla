-------------------------- MODULE HookAuthorization --------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Fault
Devices == {"a","b"}
Scopes == {"shared","project"}
Digests == {1,2}
Tokens == {1,2}
NoRequest == [device |-> "a", scope |-> "shared", id |-> 0, state |-> "locked"]
Bindings == [token : Tokens, digest : Digests]
VARIABLES domain, grant, requestId, source, approval, activation, lastToken,
          cached, badManagement, badInvocation, projection
vars == <<domain,grant,requestId,source,approval,activation,lastToken,
          cached,badManagement,badInvocation,projection>>
Init ==
    /\ domain \in {"management","runtime","publication"}
    /\ grant = NoRequest /\ requestId = 0
    /\ source = 1 /\ approval = 0 /\ activation = 0 /\ lastToken = 0
    /\ cached = {} /\ badManagement = FALSE /\ badInvocation = FALSE
    /\ projection = [configured |-> TRUE, owned |-> TRUE, foreign |-> TRUE, unmanaged |-> TRUE, reconciled |-> FALSE, checkoutCurrent |-> TRUE]

\* One outstanding request/lease; exact device, scope and request identity.
\* Time passing beyond its TTL is represented by expiration, not a wall-clock model.
Request(d,s) ==
    /\ domain = "management" /\ grant.state = "locked" /\ requestId < 2
    /\ requestId' = requestId + 1
    /\ grant' = [device |-> d, scope |-> s, id |-> requestId', state |-> "pending"]
    /\ UNCHANGED <<domain,source,approval,activation,lastToken,cached,badManagement,badInvocation,projection>>
Confirm(id) ==
    /\ domain = "management" /\ grant.state = "pending"
    /\ (grant.id = id \/ Fault = "oldRequest")
    /\ grant' = [grant EXCEPT !.state = "granted"]
    /\ badManagement' = (badManagement \/ id # grant.id)
    /\ UNCHANGED <<domain,requestId,source,approval,activation,lastToken,cached,badInvocation,projection>>
CloseOrExpire ==
    /\ domain = "management" /\ grant.state # "locked"
    /\ grant' = NoRequest
    /\ UNCHANGED <<domain,requestId,source,approval,activation,lastToken,cached,badManagement,badInvocation,projection>>
CanManage(d,s) == grant.state = "granted" /\ grant.device = d /\ grant.scope = s
Manage(d,s) ==
    /\ domain = "management"
    /\ (CanManage(d,s) \/ (Fault = "wrongScope" /\ grant.state = "granted" /\ grant.device = d))
    /\ badManagement' = (badManagement \/ ~CanManage(d,s))
    /\ UNCHANGED <<domain,grant,requestId,source,approval,activation,lastToken,cached,badInvocation,projection>>

\* One package/backend and two different exact byte digests. Returning to an
\* identical digest is allowed; re-enabling after revocation uses a fresh token.
Edit(d) ==
    /\ domain = "runtime" /\ source # d /\ source' = d
    /\ UNCHANGED <<domain,grant,requestId,approval,activation,lastToken,cached,badManagement,badInvocation,projection>>
Approve(d) ==
    /\ domain = "runtime" /\ source = d
    /\ approval' = d /\ activation' = 0
    /\ UNCHANGED <<domain,grant,requestId,source,lastToken,cached,badManagement,badInvocation,projection>>
Enable ==
    /\ domain = "runtime" /\ approval = source /\ activation = 0 /\ lastToken < 2
    /\ lastToken' = lastToken + 1 /\ activation' = lastToken'
    /\ UNCHANGED <<domain,grant,requestId,source,approval,cached,badManagement,badInvocation,projection>>
Disable ==
    /\ domain = "runtime" /\ activation # 0 /\ activation' = 0
    /\ UNCHANGED <<domain,grant,requestId,source,approval,lastToken,cached,badManagement,badInvocation,projection>>
Revoke ==
    /\ domain = "runtime" /\ approval # 0
    /\ approval' = 0 /\ activation' = 0
    /\ UNCHANGED <<domain,grant,requestId,source,lastToken,cached,badManagement,badInvocation,projection>>
Publish ==
    /\ domain = "runtime" /\ activation # 0 /\ approval = source
    /\ cached' = cached \cup {[token |-> activation, digest |-> approval]}
    /\ projection' = [projection EXCEPT !.owned = TRUE]
    /\ UNCHANGED <<domain,grant,requestId,source,approval,activation,lastToken,badManagement,badInvocation>>
RemoveRuntimePublication ==
    /\ domain = "runtime" /\ projection.owned
    /\ projection' = [projection EXCEPT !.owned = FALSE]
    /\ UNCHANGED <<domain,grant,requestId,source,approval,activation,lastToken,cached,badManagement,badInvocation>>
ReplaceCheckout ==
    /\ domain = "runtime" /\ projection.checkoutCurrent
    /\ projection' = [projection EXCEPT !.checkoutCurrent = FALSE]
    /\ UNCHANGED <<domain,grant,requestId,source,approval,activation,lastToken,cached,badManagement,badInvocation>>
\* Cached registrations survive disable and restart. Admission is the last
\* local authorization check, not a claim that an admitted process is undone.
CanInvoke(b,scopeOK,snapshotOK,launchOK) ==
    /\ activation = b.token /\ approval = b.digest /\ source = b.digest
    /\ scopeOK /\ snapshotOK /\ launchOK /\ projection.owned /\ projection.checkoutCurrent
Invoke(b,scopeOK,snapshotOK,launchOK) ==
    /\ domain = "runtime" /\ b \in cached
    /\ (CanInvoke(b,scopeOK,snapshotOK,launchOK)
        \/ (Fault = "staleToken" /\ activation # 0 /\ approval = b.digest /\ source = b.digest /\ scopeOK /\ snapshotOK /\ launchOK /\ projection.owned /\ projection.checkoutCurrent)
        \/ (Fault = "staleDigest" /\ activation = b.token /\ approval = b.digest /\ scopeOK /\ snapshotOK /\ launchOK /\ projection.owned /\ projection.checkoutCurrent)
        \/ (Fault = "wrongLaunch" /\ activation = b.token /\ approval = b.digest /\ source = b.digest /\ scopeOK /\ snapshotOK /\ projection.owned /\ projection.checkoutCurrent)
        \/ (Fault = "removedPublication" /\ activation = b.token /\ approval = b.digest /\ source = b.digest /\ scopeOK /\ snapshotOK /\ launchOK /\ projection.checkoutCurrent)
        \/ (Fault = "replacedCheckout" /\ activation = b.token /\ approval = b.digest /\ source = b.digest /\ scopeOK /\ snapshotOK /\ launchOK /\ projection.owned))
    /\ badInvocation' = (badInvocation \/ ~CanInvoke(b,scopeOK,snapshotOK,launchOK))
    /\ UNCHANGED <<domain,grant,requestId,source,approval,activation,lastToken,cached,badManagement,projection>>

\* Independent publication slice: one selected owned entry, another scope
\* and an unmanaged native entry. Successful reconciliation is not execution.
DisableBackend ==
    /\ domain = "publication" /\ projection.configured
    /\ projection' = [projection EXCEPT !.configured = FALSE, !.reconciled = FALSE]
    /\ UNCHANGED <<domain,grant,requestId,source,approval,activation,lastToken,cached,badManagement,badInvocation>>
\* A retry on another backend must not remove this disabled registration.
ReconcileDisabled(selected) ==
    /\ domain = "publication" /\ ~projection.configured
    /\ projection' = [projection EXCEPT
           !.owned = IF (selected /\ Fault # "skipDisabled") \/ (~selected /\ Fault = "widenRetry") THEN FALSE ELSE @,
           !.reconciled = @ \/ selected]
    /\ UNCHANGED <<domain,grant,requestId,source,approval,activation,lastToken,cached,badManagement,badInvocation>>

Next == RemoveRuntimePublication \/ ReplaceCheckout \/ DisableBackend \/ (\E selected \in BOOLEAN: ReconcileDisabled(selected)) \/ CloseOrExpire \/ Enable \/ Disable \/ Revoke \/ Publish
    \/ (\E d \in Devices, s \in Scopes: Request(d,s) \/ Manage(d,s))
    \/ (\E id \in Tokens: Confirm(id))
    \/ (\E d \in Digests: Edit(d) \/ Approve(d))
    \/ (\E b \in Bindings, scopeOK \in BOOLEAN, snapshotOK \in BOOLEAN, launchOK \in BOOLEAN:
           Invoke(b,scopeOK,snapshotOK,launchOK))
Spec == Init /\ [][Next]_vars
TypeOK ==
    /\ domain \in {"management","runtime","publication"}
    /\ grant \in [device:Devices,scope:Scopes,id:0..2,state:{"locked","pending","granted"}]
    /\ requestId \in 0..2 /\ source \in Digests /\ approval \in 0..2
    /\ activation \in 0..2 /\ lastToken \in 0..2 /\ cached \subseteq Bindings
    /\ badManagement \in BOOLEAN /\ badInvocation \in BOOLEAN
    /\ projection \in [configured:BOOLEAN,owned:BOOLEAN,foreign:BOOLEAN,unmanaged:BOOLEAN,reconciled:BOOLEAN,checkoutCurrent:BOOLEAN]
ScopedManagement == ~badManagement
CurrentHookAdmission == ~badInvocation
DisabledReconciliation == (domain = "publication" /\ projection.reconciled /\ ~projection.configured) => ~projection.owned
PreserveOtherRegistrations ==
    /\ projection.foreign /\ projection.unmanaged
    /\ (domain = "publication" /\ ~projection.reconciled) => projection.owned
=============================================================================
