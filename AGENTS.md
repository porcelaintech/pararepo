# Pararepo repository workflow

For a new repository change or requested investigation, register each independently acceptable outcome with `pararepo_begin` before starting work. Use `target=research` for investigations. For follow-ups, use `pararepo_context` and continue the existing Matrix. Ordinary discussion needs no registration.

Use the identity supplied by the native hook when present. When the connected MCP client supplies conversation and turn metadata, omit identity arguments. Existing Work clients may keep their host hint. If registration fails, surface the returned error before editing. Use the registered worktree, review intake, report activity and deliver through Pararepo. End a metadata-bound turn with `pararepo_work_end_turn`.
