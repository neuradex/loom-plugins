/-!
# The LOOM_MEMORY_GRAPH routing rule, as a small model

Mirrors `decideGraph` (src/agent/graph-source.ts) and the routing ledger
(src/agent/routing.ts). Paths are real paths (after realpath) as lists of
components from the filesystem root. See README.md for what is and is not modelled.
-/

abbrev Path := List String

/-- What one folder's .loom.yml says. -/
inductive Pin where
  | none                  -- no .loom.yml in this folder
  | personal              -- `graph: ""` or a bare `graph:`
  | settings              -- a .loom.yml with no graph key
  | graph (g : String)    -- `graph: <slug>`
  | unreadable            -- broken YAML, or a graph that is not a string
  deriving DecidableEq

/-- Keeps memory personal for every folder below it (a doubt counts). -/
def Pin.pinsBelow : Pin → Bool
  | .personal | .unreadable => true
  | _ => false

/-- As the nearest file, binds personal memory. -/
def Pin.empty : Pin → Bool
  | .personal | .settings | .unreadable => true
  | _ => false

def Pin.hasGraph : Pin → Bool
  | .none | .settings => false
  | _ => true

/-- The folder and its ancestors, root first. -/
def prefixes : Path → List Path
  | [] => [[]]
  | x :: xs => [] :: (prefixes xs).map (x :: ·)

abbrev World := Path → Pin

/-- The nearest .loom.yml on the real path. -/
def nearest (w : World) (c : Path) : Option Pin :=
  ((prefixes c).reverse.find? (fun q => w q != .none)).map w

/-- What routing without the variable gives (the lexical .loom.yml walk): never the variable. -/
inductive Lexical where
  | file (g : Option String)   -- the nearest lexical .loom.yml's graph; none = personal
  | dflt                       -- no .loom.yml: the account default
  deriving DecidableEq

/-- Where a session's graph comes from. `env g` is the graph LOOM_MEMORY_GRAPH chose. -/
inductive Choice where
  | env (g : Option String)
  | file (g : Option String)
  | dflt
  deriving DecidableEq

def Lexical.toChoice : Lexical → Choice
  | .file g => .file g
  | .dflt => .dflt

/-- LOOM_MEMORY_GRAPH_ROOT: unset or empty; not absolute or its realpath fails; or a real path. -/
inductive Root where
  | unset
  | invalid
  | real (r : Path)

/-- Without the variable's effect: the lexical result, except that a personal nearest file on
the real path wins over a lexical one that is not personal (a symlink out of a private project). -/
def fallback (w : World) (cwd : Option Path) (lex : Lexical) : Choice :=
  match cwd, lex with
  | some c, .file (some _) | some c, .dflt =>
    if ((nearest w c).map Pin.empty).getD false then .file none else lex.toChoice
  | _, _ => lex.toChoice

/-- Without a root: the nearest real-path file has a graph key, or any real-path ancestor pins
personal, or the lexical walk found such a pin (`lexPinned`). -/
def pinned (w : World) (c : Path) (lexPinned : Bool) : Bool :=
  lexPinned || ((nearest w c).map Pin.hasGraph).getD false || (prefixes c).any (fun q => (w q).pinsBelow)

/-- The hook's decision for a new session. `cwd` is its real path, none when realpath fails. -/
def decide (w : World) (e : Option String) (root : Root) (cwd : Option Path) (lex : Lexical) (lexPinned : Bool) : Choice :=
  match root, cwd with
  | .real r, some c => if r.isPrefixOf c then .env e else fallback w cwd lex
  | .unset, some c => if pinned w c lexPinned then fallback w cwd lex else .env e
  | _, _ => fallback w cwd lex

theorem fallback_not_env (w : World) (cwd : Option Path) (lex : Lexical) (g : Option String) :
    fallback w cwd lex ≠ .env g := by
  unfold fallback
  cases cwd <;> cases lex <;> simp [Lexical.toChoice]
  all_goals (try split) <;> simp_all [Lexical.toChoice]
  all_goals (try split) <;> simp_all

/-- **P1.** With a root, the variable's graph is chosen only when the real cwd resolves and is
inside the real root. A real cwd outside it, or one that does not resolve, never gets it. -/
theorem outside_root_never_env (w : World) (e g : Option String) (r : Path) (cwd : Option Path)
    (lex : Lexical) (lp : Bool) (h : decide w e (.real r) cwd lex lp = .env g) :
    ∃ c, cwd = some c ∧ r.isPrefixOf c = true := by
  cases cwd with
  | none => exact absurd h (fallback_not_env w none lex g)
  | some c =>
    refine ⟨c, rfl, ?_⟩
    simp only [decide] at h
    split at h
    · assumption
    · exact absurd h (fallback_not_env w (some c) lex g)

theorem invalid_root_never_env (w : World) (e g : Option String) (cwd : Option Path) (lex : Lexical) (lp : Bool) :
    decide w e .invalid cwd lex lp ≠ .env g := by
  cases cwd <;> exact fallback_not_env w _ lex g

theorem mem_prefixes_any (w : World) (c q : Path) (hq : q ∈ prefixes c) (hp : w q = .personal) :
    (prefixes c).any (fun q => (w q).pinsBelow) = true :=
  List.any_eq_true.mpr ⟨q, hq, by simp [hp, Pin.pinsBelow]⟩

/-- **P2.** A `graph: ""` pin on the real ancestry is never overridden by the variable, unless
the real cwd is inside a real root. -/
theorem personal_pin_never_overridden (w : World) (e g : Option String) (root : Root) (c q : Path)
    (lex : Lexical) (lp : Bool) (hq : q ∈ prefixes c) (hp : w q = .personal)
    (hroot : ∀ r, root = .real r → r.isPrefixOf c = false) :
    decide w e root (some c) lex lp ≠ .env g := by
  cases root with
  | unset =>
    have hpin : pinned w c lp = true := by simp [pinned, mem_prefixes_any w c q hq hp]
    simp only [decide, hpin, if_true]
    exact fallback_not_env w _ lex g
  | invalid => exact fallback_not_env w _ lex g
  | real r =>
    simp only [decide, hroot r rfl]
    exact fallback_not_env w _ lex g

/-! ## Hooks and receiptless tool calls agree

The ledger keys bindings by real path. A hook binds a new session to the decision at its real
cwd, or keeps an existing session's graph and records its latest real cwd (`last`). A tool call
with only a cwd answers the graph of the bindings matching that real path, refuses (none) when
they disagree, and otherwise uses the same decision a new session there would get. -/

structure Binding where
  session : Nat
  key : Path
  last : Option Path
  graph : Choice

abbrev Ledger := List Binding

def Binding.matches (k : Path) (b : Binding) : Bool := b.key == k || b.last == some k

def hook (L : Ledger) (s : Nat) (k : Path) (fresh : Choice) : Ledger × Choice :=
  match L.find? (·.session == s) with
  | some b => (L.map (fun x => if x.session == s then { x with last := some k } else x), b.graph)
  | none => ({ session := s, key := k, last := none, graph := fresh } :: L, fresh)

def tool (L : Ledger) (k : Path) (fresh : Choice) : Option Choice :=
  match L.filter (Binding.matches k) with
  | [] => some fresh
  | b :: rest => if rest.all (fun x => x.graph == b.graph) then some b.graph else none

/-- switch_graph changes a session's graph and keeps `last` (an upsert, not a replace). -/
def switch (L : Ledger) (s : Nat) (g : Choice) : Ledger :=
  L.map (fun x => if x.session == s then { x with graph := g } else x)

/-- Any binding matching a real path decides what a tool call there may answer. -/
theorem tool_answers_binding (L : Ledger) (k : Path) (f g : Choice) (b : Binding)
    (hb : b ∈ L) (hm : b.matches k = true) (ht : tool L k f = some g) : g = b.graph := by
  have hf : b ∈ L.filter (Binding.matches k) := List.mem_filter.mpr ⟨hb, hm⟩
  unfold tool at ht
  split at ht
  · rename_i heq; rw [heq] at hf; cases hf
  · rename_i h rest heq
    rw [heq] at hf
    split at ht
    · rename_i hall
      cases ht
      cases List.mem_cons.mp hf with
      | inl e => rw [e]
      | inr hr =>
        have := List.all_eq_true.mp hall b hr
        simp at this
        exact this.symm
    · cases ht

theorem find_some_mem {L : Ledger} {s : Nat} {b : Binding} (h : L.find? (·.session == s) = some b) :
    b ∈ L ∧ b.session = s := by
  have hm := List.mem_of_find?_eq_some h
  have hs := List.find?_some h
  simp at hs
  exact ⟨hm, hs⟩

/-- **Agreement.** After a session's hook at real path k, a tool call at k answers that hook's
graph or refuses as ambiguous; it never answers another graph. -/
theorem hook_then_tool_agree (L : Ledger) (s : Nat) (k : Path) (fresh f g : Choice)
    (ht : tool (hook L s k fresh).1 k f = some g) : g = (hook L s k fresh).2 := by
  unfold hook at ht ⊢
  split at ht
  · rename_i b hfind
    simp only [hfind] at ⊢
    obtain ⟨hb, hs⟩ := find_some_mem hfind
    let b' : Binding := { b with last := some k }
    have hb' : b' ∈ L.map (fun x => if x.session == s then { x with last := some k } else x) :=
      List.mem_map.mpr ⟨b, hb, by simp [hs, b']⟩
    exact tool_answers_binding _ k f g b' hb' (by simp [Binding.matches, b']) ht
  · rename_i hfind
    simp only [hfind] at ⊢
    exact tool_answers_binding _ k f g _ (List.mem_cons_self ..) (by simp [Binding.matches]) ht

/-- A switch keeps every binding matching the paths it matched, so agreement survives it: a tool
call where the session last ran answers the switched graph or refuses. -/
theorem switch_then_tool_agree (L : Ledger) (s : Nat) (k : Path) (g' f g : Choice) (b : Binding)
    (hb : b ∈ L) (hs : b.session = s) (hm : b.matches k = true)
    (ht : tool (switch L s g') k f = some g) : g = g' := by
  have hb' : { b with graph := g' } ∈ switch L s g' :=
    List.mem_map.mpr ⟨b, hb, by simp [hs]⟩
  have := tool_answers_binding _ k f g _ hb' (by simpa [Binding.matches] using hm) ht
  simpa using this
