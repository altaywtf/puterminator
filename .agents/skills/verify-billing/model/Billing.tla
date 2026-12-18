---- MODULE Billing ----
EXTENDS Naturals
CONSTANT Fence
Workers == 1..2
VARIABLES pending, sdk, calls, charged, evidence, phase, alarms, absorbed
vars == <<pending, sdk, calls, charged, evidence, phase, alarms, absorbed>>

Init ==
  /\ pending = TRUE /\ sdk = "new" /\ calls = 0
  /\ charged = 0 /\ evidence = FALSE /\ absorbed = FALSE
  /\ phase = [i \in Workers |-> "idle"] /\ alarms = 0

Claim ==
  /\ sdk = "new" /\ sdk' = "claimed"
  /\ UNCHANGED <<pending, calls, charged, evidence, phase, alarms>>

Dispatch ==
  /\ sdk = "claimed" /\ calls < 2
  /\ sdk' = "unknown" /\ calls' = calls + 1
  /\ UNCHANGED <<pending, charged, evidence, phase, alarms>>

RecoverUnused ==
  /\ pending /\ sdk \in {"new", "claimed"}
  /\ sdk' = "unused"
  /\ UNCHANGED <<pending, calls, charged, evidence, phase, alarms>>

Identify ==
  /\ sdk = "unknown" /\ sdk' = "identified"
  /\ UNCHANGED <<pending, calls, charged, evidence, phase, alarms>>

FinalReceipt ==
  /\ sdk = "identified" /\ ~evidence /\ evidence' = TRUE
  /\ UNCHANGED <<pending, calls, charged, sdk, phase, alarms>>

Alarm ==
  /\ pending /\ alarms < 3 /\ alarms' = alarms + 1
  /\ UNCHANGED <<pending, calls, charged, sdk, phase, evidence>>

Read(i) ==
  /\ pending /\ phase[i] = "idle" /\ (evidence \/ sdk = "unused")
  /\ phase' = [phase EXCEPT ![i] = "verified"]
  /\ UNCHANGED <<pending, calls, charged, sdk, evidence, alarms>>

Settle(i) ==
  /\ phase[i] = "verified" /\ (pending \/ ~Fence)
  /\ pending' = FALSE /\ charged' = IF evidence THEN charged + 1 ELSE charged
  /\ phase' = [phase EXCEPT ![i] = "idle"]
  /\ UNCHANGED <<calls, sdk, evidence, alarms>>

Evict ==
  /\ phase' = [i \in Workers |-> "idle"]
  /\ UNCHANGED <<pending, calls, charged, sdk, evidence, alarms>>

Absorb ==
  /\ pending /\ alarms = 3 /\ ~evidence /\ sdk # "unused"
  /\ pending' = FALSE /\ absorbed' = TRUE
  /\ UNCHANGED <<sdk, calls, charged, evidence, phase, alarms>>

Next == Absorb \/ (UNCHANGED absorbed /\
        (Claim \/ Dispatch \/ RecoverUnused \/ Identify \/ FinalReceipt \/ Alarm \/ Evict
        \/ \E i \in Workers : Read(i) \/ Settle(i)))
Spec == Init /\ [][Next]_vars
TypeOK == /\ pending \in BOOLEAN /\ evidence \in BOOLEAN
          /\ calls \in 0..2 /\ alarms \in 0..3 /\ charged \in 0..2
          /\ phase \in [Workers -> {"idle", "verified"}]
          /\ sdk \in {"new", "claimed", "unused", "unknown", "identified"}
NoReplay == calls <= 1
NoEstimate == ~evidence => charged = 0
KeepUnknown == /\ (calls = 1 /\ ~evidence) => (pending \/ absorbed)
               /\ absorbed => (alarms = 3 /\ ~pending /\ charged = 0)
SettleOnce == charged = (IF evidence /\ ~pending /\ ~absorbed THEN 1 ELSE 0)
====
