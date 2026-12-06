---
name: memlab-leak-hunt-design
metadata:
  oncalls: memory_lab
  strict: true
  apply_to_path: 'www/scripts/webspeed/memory_lab/packages/mcp-server/.*'
---

# MemLab leak hunt: follow the design doc

This code is part of the memlab leak-hunt system. Its design spec is the
Google Doc "MemLab Leak Hunt: Technical Design", and that Doc is the only
source of truth:
https://docs.google.com/document/d/1RuCNsiEj9PivlCuxP5nbawe7QPyUILQI1y5_euw5OAQ/edit?tab=t.0

Read it with `meta google.docs get --id=1RuCNsiEj9PivlCuxP5nbawe7QPyUILQI1y5_euw5OAQ --tab-id=<tab> --output=markdown`
(tab ids: `meta google.docs.tab list --id=1RuCNsiEj9PivlCuxP5nbawe7QPyUILQI1y5_euw5OAQ --limit=200`).

- Before changing this code, read the Doc's tab for this component and tab
  "1. Design Principles and Invariants" (`t.m9t9n5x9eh85`). Keep every
  invariant there, above all the foundational one: every leak-hunt run, by
  any person, agent or job on any host, is recorded in the leak-hunt store
  and visible in the runs app.
- Extend through the seams in tab "10. Extending the System"
  (`t.1q6qvasp3ale`). Do not add a parallel driver, record format or upload
  path.
- When a change alters a contract the Doc describes (a file format, record
  field, route, exit code, verdict or invariant), update the Doc's tab in the
  same change, and name the tab in the diff summary.
- Never add a copy of the spec to the repository: no `docs/leak-hunt/`
  tree, no markdown file of the Doc or of any tab, and no file that restates
  it. Link to the Doc instead. A repository copy drifted from the Doc within
  days and was removed on 2026-12-04.
