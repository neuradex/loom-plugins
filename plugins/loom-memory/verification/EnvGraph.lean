/-!
# The LOOM_MEMORY_GRAPH routing rule, as a small model

Mirrors `decideGraph` (src/agent/graph-source.ts) and the routing ledger's receiptless lookup
(`Routing.select` with only a cwd, src/agent/routing.ts). Paths are real paths: lists of
components from the filesystem root, after realpath, or for a folder that does not exist,
after the realpath of its nearest existing ancestor (`located`). See README.md.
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

/-- Where a new session's graph comes from. `env g` is the graph LOOM_MEMORY_GRAPH chose. -/
inductive Choice where
  | env (g : Option String)
  | file (g : Option String)
  | dflt
  deriving DecidableEq

def Lexical.toChoice : Lexical → Choice
  | .file g => .file g
  | .dflt => .dflt

/-- The graph a choice captures to; `cfg` is config.json's account default. -/
def Choice.slug (cfg : Option String) : Choice → Option String
  | .env g | .file g => g
  | .dflt => cfg

/-- A .loom.yml keeps this folder personal (`pinsPersonal` in graph-source.ts). -/
def Choice.pinsPersonal : Choice → Bool
  | .file none => true
  | _ => false

/-- LOOM_MEMORY_GRAPH_ROOT: unset or empty; not absolute or its realpath fails; or a real path. -/
inductive Root where
  | unset
  | invalid
  | real (r : Path)

/-- Without the variable's effect: the lexical result, except that a nearest file on the real
path that binds personal wins over a lexical result that is not personal. -/
def fallback (w : World) (c : Path) (lex : Lexical) : Choice :=
  match lex with
  | .file (some _) | .dflt => if ((nearest w c).map Pin.empty).getD false then .file none else lex.toChoice
  | .file none => lex.toChoice

/-- Without a root: the nearest real-path file has a graph key, any real-path ancestor pins
personal, or the lexical walk found such a pin (`lexPinned`). -/
def pinned (w : World) (c : Path) (lexPinned : Bool) : Bool :=
  lexPinned || ((nearest w c).map Pin.hasGraph).getD false || (prefixes c).any (fun q => (w q).pinsBelow)

/-- The decision for a new session at real path `c`. `resolved`: realpath of the cwd itself
succeeded (false for a folder that does not exist; `c` is then placed by its nearest existing
ancestor). Only a resolved path can be inside the root. -/
def route (w : World) (e : Option String) (root : Root) (c : Path) (resolved : Bool) (lex : Lexical) (lexPinned : Bool) : Choice :=
  match root with
  | .real r => if resolved && r.isPrefixOf c then .env e else fallback w c lex
  | .unset => if !resolved || pinned w c lexPinned then fallback w c lex else .env e
  | .invalid => fallback w c lex

theorem fallback_not_env (w : World) (c : Path) (lex : Lexical) (g : Option String) :
    fallback w c lex ≠ .env g := by
  cases lex with
  | dflt => simp only [fallback, Lexical.toChoice]; split <;> simp
  | file x => cases x <;> simp only [fallback, Lexical.toChoice] <;> (try split) <;> simp

/-- **P1.** With a root, the variable's graph is chosen only when the cwd's realpath succeeds
and lies inside the root's real path. A real cwd outside it, or one that does not resolve,
never gets it. -/
theorem outside_root_never_env (w : World) (e g : Option String) (r c : Path) (resolved : Bool)
    (lex : Lexical) (lp : Bool) (h : route w e (.real r) c resolved lex lp = .env g) :
    resolved = true ∧ r.isPrefixOf c = true := by
  simp only [route] at h
  split at h
  · rename_i hc; simpa using hc
  · exact absurd h (fallback_not_env w c lex g)

theorem invalid_root_never_env (w : World) (e g : Option String) (c : Path) (resolved : Bool) (lex : Lexical) (lp : Bool) :
    route w e .invalid c resolved lex lp ≠ .env g :=
  fallback_not_env w c lex g

theorem mem_prefixes_any (w : World) (c q : Path) (hq : q ∈ prefixes c) (hp : w q = .personal) :
    (prefixes c).any (fun q => (w q).pinsBelow) = true :=
  List.any_eq_true.mpr ⟨q, hq, by simp [hp, Pin.pinsBelow]⟩

/-- **P2.** A `graph: ""` pin on the real ancestry is never overridden by the variable, unless
the cwd resolves inside a real root. -/
theorem personal_pin_never_overridden (w : World) (e g : Option String) (root : Root) (c q : Path)
    (resolved : Bool) (lex : Lexical) (lp : Bool) (hq : q ∈ prefixes c) (hp : w q = .personal)
    (hroot : ∀ r, root = .real r → resolved = true → r.isPrefixOf c = false) :
    route w e root c resolved lex lp ≠ .env g := by
  cases root with
  | unset =>
    have hpin : pinned w c lp = true := by simp [pinned, mem_prefixes_any w c q hq hp]
    simp only [route, hpin, Bool.or_true, ite_true]
    exact fallback_not_env w c lex g
  | invalid => exact fallback_not_env w c lex g
  | real r =>
    simp only [route]
    cases resolved with
    | false => simpa using fallback_not_env w c lex g
    | true => simp only [hroot r rfl rfl]; simpa using fallback_not_env w c lex g

/-! ## Receiptless tool calls

The ledger keys bindings by real path (`ledgerKey`). A hook binds a new session to the decision
at its real cwd, or keeps an existing session's graph and records its latest real cwd (`last`).
A tool call with only a cwd answers the graph of the bindings matching that real path, refuses
(none) when they disagree, and otherwise uses the decision a new session there would get. In a
folder a .loom.yml keeps personal, only personal bindings count. -/

structure Binding where
  session : Nat
  key : Path
  last : Option Path
  graph : Option String

abbrev Ledger := List Binding

def Binding.matches (k : Path) (b : Binding) : Bool := b.key == k || b.last == some k

/-- Whether a binding may answer a tool call at `k`, given the decision `f` there. -/
def counts (k : Path) (f : Choice) (b : Binding) : Bool :=
  b.matches k && (!f.pinsPersonal || b.graph == none)

def hook (L : Ledger) (s : Nat) (k : Path) (fresh : Option String) : Ledger × Option String :=
  match L.find? (·.session == s) with
  | some b => (L.map (fun x => if x.session == s then { x with last := some k } else x), b.graph)
  | none => ({ session := s, key := k, last := none, graph := fresh } :: L, fresh)

def tool (L : Ledger) (k : Path) (f : Choice) (cfg : Option String) : Option (Option String) :=
  match L.filter (counts k f) with
  | [] => some (f.slug cfg)
  | b :: rest => if rest.all (fun x => x.graph == b.graph) then some b.graph else none

/-- switch_graph changes a session's graph and keeps `last` (an upsert, not a replace). -/
def switch (L : Ledger) (s : Nat) (g : Option String) : Ledger :=
  L.map (fun x => if x.session == s then { x with graph := g } else x)

/-- Whatever a tool call answers comes from one counting binding, and all of them agree. -/
theorem tool_answers_counting (L : Ledger) (k : Path) (f : Choice) (cfg g : Option String) (b : Binding)
    (hb : b ∈ L) (hc : counts k f b = true) (ht : tool L k f cfg = some g) : g = b.graph := by
  have hf : b ∈ L.filter (counts k f) := List.mem_filter.mpr ⟨hb, hc⟩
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

/-- **Pins win for tools.** Where a .loom.yml keeps the folder personal, a tool call answers
personal memory or refuses, whatever sessions moved there. -/
theorem tool_respects_pin (L : Ledger) (k : Path) (f : Choice) (cfg g : Option String)
    (hp : f.pinsPersonal = true) (ht : tool L k f cfg = some g) : g = none := by
  have hf : f = .file none := by cases f <;> simp_all [Choice.pinsPersonal] <;> split at hp <;> simp_all
  unfold tool at ht
  split at ht
  · cases ht; simp [hf, Choice.slug]
  · rename_i b rest heq
    have hb : b ∈ L.filter (counts k f) := by rw [heq]; exact List.mem_cons_self ..
    have := (List.mem_filter.mp hb).2
    simp [counts, hp] at this
    split at ht
    · cases ht; exact this.2
    · cases ht

theorem tool_answers_binding (L : Ledger) (k : Path) (f : Choice) (cfg g : Option String) (b : Binding)
    (hb : b ∈ L) (hm : b.matches k = true) (ht : tool L k f cfg = some g) :
    g = b.graph ∨ (f.pinsPersonal = true ∧ g = none) := by
  cases hp : f.pinsPersonal with
  | true => exact Or.inr ⟨rfl, tool_respects_pin L k f cfg g hp ht⟩
  | false => exact Or.inl (tool_answers_counting L k f cfg g b hb (by simp [counts, hm, hp]) ht)

theorem find_some_mem {L : Ledger} {s : Nat} {b : Binding} (h : L.find? (·.session == s) = some b) :
    b ∈ L ∧ b.session = s := by
  have hm := List.mem_of_find?_eq_some h
  have hs := List.find?_some h
  simp at hs
  exact ⟨hm, hs⟩

/-- **Agreement.** After a session's hook at real path k, a tool call at k answers that hook's
graph, refuses as ambiguous, or, only where a .loom.yml keeps k personal, answers personal. -/
theorem hook_then_tool_agree (L : Ledger) (s : Nat) (k : Path) (fresh : Option String) (f : Choice)
    (cfg g : Option String) (ht : tool (hook L s k fresh).1 k f cfg = some g) :
    g = (hook L s k fresh).2 ∨ (f.pinsPersonal = true ∧ g = none) := by
  cases hfind : L.find? (·.session == s) with
  | some b =>
    simp only [hook, hfind] at ht ⊢
    obtain ⟨hb, hs⟩ := find_some_mem hfind
    refine tool_answers_binding _ k f cfg g { b with last := some k } ?_ (by simp [Binding.matches]) ht
    exact List.mem_map.mpr ⟨b, hb, by simp [hs]⟩
  | none =>
    simp only [hook, hfind] at ht ⊢
    exact tool_answers_binding _ k f cfg g _ (List.mem_cons_self ..) (by simp [Binding.matches]) ht

/-- A switch keeps the paths a binding matches, so agreement survives it: a tool call where the
session last ran answers the switched graph, refuses, or answers personal in a pinned folder. -/
theorem switch_then_tool_agree (L : Ledger) (s : Nat) (k : Path) (g' : Option String) (f : Choice)
    (cfg g : Option String) (b : Binding) (hb : b ∈ L) (hs : b.session = s) (hm : b.matches k = true)
    (ht : tool (switch L s g') k f cfg = some g) : g = g' ∨ (f.pinsPersonal = true ∧ g = none) := by
  have hb' : { b with graph := g' } ∈ switch L s g' :=
    List.mem_map.mpr ⟨b, hb, by simp [hs]⟩
  exact tool_answers_binding _ k f cfg g _ hb' (by simpa [Binding.matches] using hm) ht

/-! check.sh fails if any of these depends on `sorryAx`. -/
#print axioms outside_root_never_env
#print axioms invalid_root_never_env
#print axioms personal_pin_never_overridden
#print axioms tool_respects_pin
#print axioms hook_then_tool_agree
#print axioms switch_then_tool_agree
