/- A reservation identifies one directory and one probe. SQLite serializes
   reservations. Only a matching pending observation can be completed. -/
inductive Approval where
  | pending | approved | modified | untrusted
  deriving DecidableEq

structure Observation where
  profile : Nat
  attempt : Nat
  state : Approval

def publish (current : Observation) (profile attempt : Nat) (state : Approval) : Observation :=
  if current.profile = profile ∧ current.attempt = attempt ∧ current.state = .pending
  then { current with state := state }
  else current

theorem separateHome (r : Observation) (p a : Nat) (s : Approval) (h : r.profile ≠ p) :
    publish r p a s = r := by simp [publish, h]

theorem superseded (r : Observation) (p a : Nat) (s : Approval) (h : r.attempt ≠ a) :
    publish r p a s = r := by simp [publish, h]

theorem settled (r : Observation) (p a : Nat) (s : Approval) (h : r.state ≠ .pending) :
    publish r p a s = r := by simp [publish, h]

#print axioms separateHome
#print axioms superseded
#print axioms settled
