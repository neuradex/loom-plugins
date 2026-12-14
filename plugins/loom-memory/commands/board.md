---
description: Show this session's working board — open and closed Loom inquiries with their answers.
---
# /loom-memory:board

Show the working board without changing it.

1. Call the local `inquiry_list` tool with the current turn's receipt. If this turn has no Loom receipt, say the board can be shown on a turn that has one; do not guess.
2. Answer in a few lines: the open inquiries by id and question, then the closed ones with their one-line answer and whether each was resolved or abandoned.

The board is local to this machine and session: questions the model opens while hunting for an answer and closes with what it found. The board itself is not sent to the graph.
