# Repository Guidelines (`orca-plugins`)

This is a **public** multi-plugin repository for Orca plugins (`https://github.com/hohiroad/orca-plugins`). Every contributor and AI agent working in this repository must follow these rules.

## Privacy & Public-Repository Safety

- **Never commit personal or environment-specific information**, including:
  - Local OS usernames, real machine/host names, SSH host aliases, or absolute local home paths
  - Personal email addresses, private IP addresses (LAN / Tailscale), internal URLs, or organization names
  - API keys, Bearer tokens, SSH keys, cookies, or any credentials/secrets
- Always use generic placeholders in code, tests, docs, and manifest defaults/placeholders (e.g., `dev-box`, `/home/dev/work/app`, `example.com`).
- Before committing, check `git diff` to ensure no local identifiers or secrets leaked into tracked files.

## Commit Message Style & Specs

Use Conventional Commits (`<prefix>: <summary>` or `<prefix>(<scope>): <summary>`):

- `feat:` — New feature or new plugin
- `fix:` — Bug fix
- `docs:` — Documentation changes
- `refactor:` — Code refactoring without behavior change
- `test:` — Adding or updating tests
- `chore:` — Maintenance, tooling, config
- `ci:` — CI / GitHub Actions workflow changes

Examples:
- `feat(ai-inbox): add SSH pull target filtering`
- `fix(ai-inbox): handle 413 payload limit without dropping socket`
- `chore: add Dependabot auto-merge workflow`

### Keep Specs in Commit Messages (No Spec Files)

- **Do not write standalone spec, design, or plan files** (e.g., `SPEC.md`, `DESIGN.md`, `PLAN.md`, `docs/spec*.md`) into the repository.
- Record specifications, design rationale, key behaviors, and trade-offs directly in the **commit message body** so the spec stays tied to the exact code change in Git history.

## Repository Layout & Pull Requests

- Keep each plugin in its own top-level directory (`<plugin-id>/`) with its own `orca-plugin.json`.
- Do not commit generated or local-only files such as `.orca/`, `node_modules/`, or logs.
- Always work on a topic branch and merge changes via Pull Request (never push directly to `main`).
- Write everything published here in English: PR titles, bodies and comments, commit messages, and docs. Text in another language is fine only as test data.
- Before opening or updating a PR for a plugin, run:
  - `orca plugin validate ./<plugin-id> --json`
  - Plugin tests (`node --test <plugin-id>/tests/*.spec.mjs` and, on Orca Desktop, `orca plugin test ./<plugin-id> --json` / `orca plugin check ./<plugin-id> --json`)
