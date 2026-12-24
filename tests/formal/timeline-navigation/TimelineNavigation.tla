---------------------------- MODULE TimelineNavigation ----------------------------
EXTENDS Integers
CONSTANT Fault
VARIABLES follow, epoch, frame, frameWindow, badFollow, badScroll, owner, oldPending, nextId, window, navigationRequested, badMerge, badClear, badBlock
vars == <<follow,epoch,frame,frameWindow,badFollow,badScroll,owner,oldPending,nextId,window,navigationRequested,badMerge,badClear,badBlock>>

\* Two request identities; a transport may deliver a completion after abort.
Init ==
    /\ follow = FALSE /\ epoch = 0 /\ frame = -1 /\ frameWindow = "initial" /\ badFollow = FALSE /\ badScroll = FALSE
    /\ owner = 0 /\ oldPending = {} /\ nextId = 0 /\ window = "initial"
    /\ navigationRequested = FALSE /\ badMerge = FALSE /\ badClear = FALSE /\ badBlock = FALSE

Prefetch ==
    /\ owner = 0 /\ ~navigationRequested /\ nextId < 2
    /\ nextId' = nextId + 1 /\ owner' = nextId'
    /\ oldPending' = oldPending \cup {nextId'}
    /\ UNCHANGED <<window,navigationRequested,badMerge,badClear,badBlock,follow,epoch,frame,badFollow,badScroll,frameWindow>>

Navigate ==
    /\ ~navigationRequested
    /\ navigationRequested' = TRUE
    /\ badBlock' = (badBlock \/ (Fault = "blockNavigation" /\ owner # 0))
    /\ owner' = IF Fault = "blockNavigation" THEN owner ELSE 0
    /\ UNCHANGED <<oldPending,nextId,window,badMerge,badClear,follow,epoch,frame,badFollow,badScroll,frameWindow>>

NavigationComplete ==
    /\ navigationRequested
    /\ window' = "explicit" /\ navigationRequested' = FALSE
    /\ UNCHANGED <<owner,oldPending,nextId,badMerge,badClear,badBlock,follow,epoch,frame,badFollow,badScroll,frameWindow>>

Complete(id) ==
    /\ id \in oldPending
    /\ oldPending' = oldPending \ {id}
    /\ IF owner = id \/ Fault = "lateMerge"
       THEN /\ window' = "prefetch"
            /\ badMerge' = (badMerge \/ owner # id)
       ELSE /\ UNCHANGED <<window,badMerge,follow,epoch,frame,badFollow,badScroll,frameWindow>>
    /\ IF owner = id \/ Fault = "lateClear"
       THEN /\ owner' = 0
            /\ badClear' = (badClear \/ (owner # 0 /\ owner # id))
       ELSE /\ UNCHANGED <<owner,badClear,follow,epoch,frame,badFollow,badScroll,frameWindow>>
    /\ UNCHANGED <<nextId,navigationRequested,badBlock,follow,epoch,frame,badFollow,badScroll,frameWindow>>

\* The follow intent is independent of the observed geometry. Epochs model
\* delayed native scroll callbacks; user movement invalidates an older frame.
ChooseFollow ==
    /\ ~follow /\ epoch < 2
    /\ follow' = TRUE /\ epoch' = epoch + 1
    /\ UNCHANGED <<frame,badFollow,badScroll,owner,oldPending,nextId,window,navigationRequested,badMerge,badClear,badBlock,frameWindow>>
MoveAway ==
    /\ follow /\ epoch < 2
    /\ follow' = FALSE /\ epoch' = epoch + 1
    /\ UNCHANGED <<frame,badFollow,badScroll,owner,oldPending,nextId,window,navigationRequested,badMerge,badClear,badBlock,frameWindow>>
CorrectGeometry ==
    /\ follow /\ frame = -1
    /\ follow' = IF Fault = "dropFollow" THEN FALSE ELSE follow
    /\ badFollow' = (badFollow \/ ~follow')
    /\ frame' = epoch /\ frameWindow' = window
    /\ UNCHANGED <<epoch,badScroll,owner,oldPending,nextId,window,navigationRequested,badMerge,badClear,badBlock>>
DeliverFrame ==
    /\ frame # -1
    /\ LET current == frame = epoch /\ follow /\ ~navigationRequested
           sameWindow == frameWindow = window
           send == (current /\ (sameWindow \/ Fault = "lateWindow")) \/ Fault = "lateScroll"
       IN badScroll' = (badScroll \/ (send /\ ~(current /\ sameWindow)))
    /\ frame' = -1
    /\ UNCHANGED <<follow,epoch,badFollow,owner,oldPending,nextId,window,navigationRequested,badMerge,badClear,badBlock,frameWindow>>

Next == ChooseFollow \/ MoveAway \/ CorrectGeometry \/ DeliverFrame \/ Prefetch \/ Navigate \/ NavigationComplete \/ (\E id \in 1..2: Complete(id))
Spec == Init /\ [][Next]_vars
ExplicitNavigationAvailable == ~badBlock
CurrentWindowOwner == ~badMerge
CurrentLoadingOwner == ~badClear
PreserveFollowIntent == ~badFollow
CurrentScrollOwner == ~badScroll
=============================================================================
