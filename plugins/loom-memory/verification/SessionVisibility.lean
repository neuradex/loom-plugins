/- The service chooses visible rows and topics. This model covers only the
   local projection of a row's title and participants. -/
def names (readable meeting : Bool) (title : Option String) (people : List String) :
    Option String × List String :=
  (if readable then title else none, if readable && meeting then people else [])

theorem withheld (meeting : Bool) (title : Option String) (people : List String) :
    names false meeting title people = (none, []) := by rfl

theorem conversation (readable : Bool) (title : Option String) (people : List String) :
    (names readable false title people).2 = [] := by cases readable <;> rfl

#print axioms withheld
#print axioms conversation
