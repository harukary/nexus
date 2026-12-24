-------------------------- MODULE ContextPublication --------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Fault
Files == {"skill","asset"}
Absent == "absent"
Missing == 2
Origins == {"common","private_user"}
NoPlan == [v |-> 0,publish |-> FALSE,o |-> Absent]
VARIABLES source, version, selected, collision, safe, phase, plan, target,
          manifest, origin, unrelated, badCurrent, badPrune, laterSafe, badPreflight
vars == <<source,version,selected,collision,safe,phase,plan,target,
          manifest,origin,unrelated,badCurrent,badPrune,laterSafe,badPreflight>>
Init ==
    /\ source \in Origins /\ version = 0 /\ selected = TRUE
    /\ collision = FALSE /\ safe = TRUE /\ phase = "idle" /\ plan = NoPlan
    /\ target = [f \in Files |-> Missing] /\ manifest = {} /\ origin = Absent
    /\ laterSafe \in BOOLEAN /\ badPreflight = FALSE
    /\ unrelated = TRUE /\ badCurrent = FALSE /\ badPrune = FALSE

SourceChange ==
    /\ phase = "idle" /\ version = 0 /\ version' = 1
    /\ UNCHANGED <<source,selected,collision,safe,phase,plan,target,manifest,origin,unrelated,badCurrent,badPrune,laterSafe,badPreflight>>
Settings ==
    /\ phase = "idle"
    /\ selected' \in BOOLEAN /\ collision' \in BOOLEAN /\ safe' \in BOOLEAN /\ laterSafe' \in BOOLEAN
    /\ UNCHANGED <<source,version,phase,plan,target,manifest,origin,unrelated,badCurrent,badPrune,badPreflight>>

Prepare ==
    /\ phase = "idle" /\ ~collision /\ safe
    /\ laterSafe \/ Fault = "skipPreflight"
    /\ plan' = [v |-> version, publish |-> selected, o |-> source]
    /\ phase' = "prepared"
    /\ UNCHANGED <<source,version,selected,collision,safe,target,manifest,origin,unrelated,badCurrent,badPrune,laterSafe,badPreflight>>
Copy(f) ==
    /\ phase = "prepared" /\ plan.publish
    /\ target' = [target EXCEPT ![f] = plan.v]
    /\ badPreflight' = (badPreflight \/ ~laterSafe)
    /\ UNCHANGED <<source,version,selected,collision,safe,phase,plan,manifest,origin,unrelated,badCurrent,badPrune,laterSafe>>
Prune ==
    /\ phase = "prepared" /\ ~plan.publish
    /\ target' = [f \in Files |-> IF f \in manifest THEN Missing ELSE target[f]]
    /\ unrelated' = IF Fault = "pruneUnmanaged" THEN FALSE ELSE unrelated
    /\ badPrune' = (badPrune \/ ~unrelated')
    /\ badPreflight' = (badPreflight \/ ~laterSafe)
    /\ UNCHANGED <<source,version,selected,collision,safe,phase,plan,manifest,origin,badCurrent,laterSafe>>

ReadBackAndManifest ==
    /\ phase = "prepared"
    /\ IF plan.publish THEN \A f \in Files: target[f] = plan.v
       ELSE \A f \in manifest: target[f] = Missing
    /\ manifest' = IF plan.publish THEN Files ELSE {}
    /\ phase' = "manifested"
    /\ UNCHANGED <<source,version,selected,collision,safe,plan,target,origin,unrelated,badCurrent,badPrune,laterSafe,badPreflight>>
WriteOrigin ==
    /\ phase = "manifested"
    /\ origin' = IF plan.publish THEN plan.o ELSE Absent
    /\ phase' = "idle" /\ plan' = NoPlan
    /\ UNCHANGED <<source,version,selected,collision,safe,target,manifest,unrelated,badCurrent,badPrune,laterSafe,badPreflight>>
Crash ==
    /\ phase # "idle" /\ phase' = "idle" /\ plan' = NoPlan
    /\ UNCHANGED <<source,version,selected,collision,safe,target,manifest,origin,unrelated,badCurrent,badPrune,laterSafe,badPreflight>>
Tamper(f) ==
    /\ phase = "idle" /\ target[f] # Missing
    /\ target' = [target EXCEPT ![f] = IF @ = 0 THEN 1 ELSE 0]
    /\ UNCHANGED <<source,version,selected,collision,safe,phase,plan,manifest,origin,unrelated,badCurrent,badPrune,laterSafe,badPreflight>>

\* Inspect actual projection, not merely the last successful publication.
\* The observable read is abstracted as one stable snapshot.
MatchesBytes == \A f \in Files: target[f] = version
MetadataOK == selected /\ ~collision /\ safe /\ manifest = Files /\ origin = source
ReportsCurrent == MetadataOK /\ (MatchesBytes \/ Fault = "trustManifest")
Observe ==
    /\ badCurrent' = (badCurrent \/ (ReportsCurrent /\ ~(MetadataOK /\ MatchesBytes)))
    /\ UNCHANGED <<source,version,selected,collision,safe,phase,plan,target,manifest,origin,unrelated,badPrune,laterSafe,badPreflight>>

Next == SourceChange \/ Settings \/ Prepare \/ Prune \/ ReadBackAndManifest
     \/ WriteOrigin \/ Crash \/ Observe
     \/ (\E f \in Files: Copy(f) \/ Tamper(f))
Spec == Init /\ [][Next]_vars
TypeOK ==
    /\ source \in Origins /\ version \in 0..1
    /\ selected \in BOOLEAN /\ collision \in BOOLEAN /\ safe \in BOOLEAN
    /\ phase \in {"idle","prepared","manifested"}
    /\ plan \in {NoPlan} \cup [v : 0..1, publish : BOOLEAN, o : Origins]
    /\ target \in [Files -> 0..2] /\ manifest \subseteq Files
    /\ origin \in Origins \cup {Absent} /\ unrelated \in BOOLEAN
    /\ badCurrent \in BOOLEAN /\ badPrune \in BOOLEAN
    /\ laterSafe \in BOOLEAN /\ badPreflight \in BOOLEAN
PreflightBeforeWrite == ~badPreflight
TruthfulPublication == ~badCurrent
UnmanagedPreserved == unrelated /\ ~badPrune

=============================================================================
