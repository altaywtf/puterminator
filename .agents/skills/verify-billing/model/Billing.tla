---- MODULE Billing ----
EXTENDS Naturals
CONSTANT Fence
Workers == 1..2
VARIABLES pending, sdk, calls, held, paid, charged, evidence, phase, alarms
vars == <<pending, sdk, calls, held, paid, charged, evidence, phase, alarms>>

Init ==
  /\ pending = TRUE /\ held = TRUE /\ sdk = "new" /\ calls = 0
  /\ paid = 0 /\ charged = 0 /\ evidence = FALSE
  /\ phase = [i \in Workers |-> "idle"] /\ alarms = 0

Claim ==
  /\ sdk = "new" /\ sdk' = "claimed"
  /\ UNCHANGED <<pending, held, calls, paid, charged, evidence, phase, alarms>>

Dispatch ==
  /\ sdk = "claimed" /\ calls < 2
  /\ sdk' = "unknown" /\ calls' = calls + 1
  /\ UNCHANGED <<pending, held, paid, charged, evidence, phase, alarms>>

RecoverUnused ==
  /\ pending /\ sdk \in {"new", "claimed"}
  /\ sdk' = "unused"
  /\ UNCHANGED <<pending, held, calls, paid, charged, evidence, phase, alarms>>

Identify ==
  /\ sdk = "unknown" /\ sdk' = "identified"
  /\ UNCHANGED <<pending, held, calls, paid, charged, evidence, phase, alarms>>

FinalReceipt ==
  /\ sdk = "identified" /\ ~evidence /\ evidence' = TRUE
  /\ UNCHANGED <<pending, held, calls, paid, charged, sdk, phase, alarms>>

Alarm ==
  /\ pending /\ alarms < 3 /\ alarms' = alarms + 1
  /\ UNCHANGED <<pending, held, calls, paid, charged, sdk, phase, evidence>>

Read(i) ==
  /\ pending /\ phase[i] = "idle" /\ (evidence \/ sdk = "unused")
  /\ phase' = [phase EXCEPT ![i] = "verified"]
  /\ UNCHANGED <<pending, held, calls, paid, charged, sdk, evidence, alarms>>

PoolReport(i) ==
  /\ phase[i] = "verified"
  /\ held' = FALSE /\ paid' = IF evidence THEN 1 ELSE 0
  /\ phase' = [phase EXCEPT ![i] = "reported"]
  /\ UNCHANGED <<pending, calls, charged, sdk, evidence, alarms>>

Settle(i) ==
  /\ phase[i] = "reported" /\ (pending \/ ~Fence)
  /\ pending' = FALSE /\ charged' = IF evidence THEN charged + 1 ELSE charged
  /\ phase' = [phase EXCEPT ![i] = "idle"]
  /\ UNCHANGED <<held, calls, paid, sdk, evidence, alarms>>

Evict ==
  /\ phase' = [i \in Workers |-> "idle"]
  /\ UNCHANGED <<pending, held, calls, paid, charged, sdk, evidence, alarms>>

Next == Claim \/ Dispatch \/ RecoverUnused \/ Identify \/ FinalReceipt \/ Alarm \/ Evict
        \/ \E i \in Workers : Read(i) \/ PoolReport(i) \/ Settle(i)
Spec == Init /\ [][Next]_vars
TypeOK == /\ pending \in BOOLEAN /\ held \in BOOLEAN /\ evidence \in BOOLEAN
          /\ calls \in 0..2 /\ alarms \in 0..3 /\ charged \in 0..2 /\ paid \in 0..1
          /\ phase \in [Workers -> {"idle", "verified", "reported"}]
          /\ sdk \in {"new", "claimed", "unused", "unknown", "identified"}
NoReplay == calls <= 1
NoEstimate == ~evidence => (paid = 0 /\ charged = 0)
KeepUnknown == (calls = 1 /\ ~evidence) => (pending /\ held)
SettleOnce == charged <= paid /\ (~pending => (~held /\ charged = paid))
====
