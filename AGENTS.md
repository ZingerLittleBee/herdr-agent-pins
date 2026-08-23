# herdr-agent-pins

Persistent pinning for Herdr agent sessions through the public plugin API.

## Project rules

- Write source code, tests, documentation, issues, and commit messages in English.
- Keep this repository independent from the Herdr source tree. Do not require Herdr core patches.
- Treat a Pin as durable user intent. Focus, activity, and read state must not remove or reorder Pins.
- Keep Herdr protocol access behind the adapter boundary. Domain code must be testable without a running Herdr server.
- Use Node.js 20 or newer and the standard library. Confirm before adding a runtime dependency.
- Use ECMAScript modules and avoid unsafe type suppression.
- Use `node --test` for behavior tests and `npm test` as the repository test entry point.
- Run `npm run check` before committing.
- Use lowercase Conventional Commit subjects, no longer than 72 characters.
- Do not add generated signatures, AI attribution, or co-author trailers.

## Architecture

- `src/pins/` owns Pin state, identity matching, ordering, and persistence.
- `src/herdr/` owns the NDJSON socket protocol and Herdr API translation.
- `src/runtime/` coordinates actions and projects Pins into Herdr.
- `src/cli.js` is the executable entry point and contains no domain policy.

## Agent skills

This repo uses Matt Pocock's agent skills workflow. Start work with the relevant workflow skill before editing:

- Use `/grill` or `/grill-with-docs` to resolve product ambiguity.
- Use `/to-spec` to turn the agreed behavior into a testable specification.
- Use `/to-tickets` to decompose accepted specifications.
- Use `/implement` for ticket implementation with test-driven development.
- Use `/code-review` for independent review against the specification and these standards.

Read the root `CONTEXT.md` before naming or changing domain concepts. Record only qualifying architectural trade-offs in `docs/adr/`.
