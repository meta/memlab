---
name: memlab-leak-hunt-design
metadata:
  oncalls: memory_lab
  strict: true
  apply_to_path: 'www/scripts/webspeed/memory_lab/packages/mcp-server/.*'
---

# MemLab leak hunt: follow the design spec

This code is part of the memlab leak-hunt system. The design spec is
`fbcode/claude-templates/components/plugins/memlab/docs/leak-hunt/README.md`.

- Before changing this code, read the spec's tab for this component and
  `01-design-principles-and-invariants.md`. Keep every invariant there,
  above all the foundational one: every leak-hunt run, by any person, agent
  or job on any host, is recorded in the leak-hunt store and visible in the
  runs app.
- Extend through the seams in `10-extending.md`. Do not add a parallel
  driver, record format or upload path.
- When a change alters a contract the spec describes (a file format, record
  field, route, exit code, verdict or invariant), update the spec in the same
  diff.
