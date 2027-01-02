/- A saved address never authorizes a credential. Only an authenticated
   connection that still owns the attempt may send. -/
inductive Attempt where
  | connecting | sent | closed

def maySend : Attempt → Bool → Bool → Bool
  | .connecting, true, false => true
  | _, _, _ => false

theorem credentialGate (phase : Attempt) (verified aborted : Bool)
    (h : maySend phase verified aborted = true) :
    phase = .connecting ∧ verified = true ∧ aborted = false := by
  cases phase <;> cases verified <;> cases aborted <;> simp_all [maySend]

#print axioms credentialGate
