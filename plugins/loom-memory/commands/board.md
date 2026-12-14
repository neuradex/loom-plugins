---
description: Show this session's working board — open and closed Loom inquiries with their answers.
---
# /loom-memory:board

Show the working board without changing it.

1. Call the local `inquiry_list` tool with the current turn's receipt (or the absolute project directory as `cwd` when no receipt was injected).
2. Answer in a few lines: the open inquiries by id and question, then the closed ones with their one-line answer and whether each was resolved or abandoned.

The board is local to this machine and session: questions the model opens while hunting for an answer and closes with what it found. Nothing on it is sent to the graph.
