---
description: Create a new Loom graph in an organization you own (does not switch to it).
argument-hint: <organization> <slug> [name]
---
# /loom-memory:create

Request: `$ARGUMENTS`

1. Call `list_graph_organizations`. Each organization already has a team graph (`defaultGraph`) that every member can read and write. If the person wants a place to record shared work, offer `/loom-memory:switch <organization>` to that team graph instead of creating one. Creating an additional graph needs an owner role; if the person owns no organization, say so and point to the team graph.
2. Resolve the organization id and the slug from the request; ask for anything missing rather than inventing a slug.
3. Call `create_graph` once. If the call fails ambiguously (timeout, lost response), call `list_graphs` before retrying — the graph may already exist.
4. Creation does not switch anything. Offer `/loom-memory:switch <slug>` to start capturing there.
