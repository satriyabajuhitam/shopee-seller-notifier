# Issue Tracker: Local Markdown

Issues and specifications for this repository live as Markdown files in `.scratch/`.

## Conventions

- **Directory structure**: One feature per directory: `.scratch/<feature-slug>/`.
- **Specification**: `.scratch/<feature-slug>/spec.md`.
- **Implementation issues**: One file per ticket at `.scratch/<feature-slug>/issues/<NN>-<slug>.md`, numbered sequentially from `01`. Never combine multiple tickets into a single file.
- **Triage state**: Recorded as a `Status:` metadata line near the top of each issue file (e.g., `Status: ready-for-agent`). See `triage-labels.md` for role strings.
- **Discussion history**: Comments and updates append to the bottom of the file under a `## Comments` heading.

## Pull Requests as a Triage Surface

**PRs as a request surface: no.** _(Flip to `yes` if external PRs should be triaged as feature requests; `/triage` reads this setting.)_

## Operational Workflows

- **Publish to the issue tracker**: Create a new file under `.scratch/<feature-slug>/` (creating parent directories if needed).
- **Fetch the relevant ticket**: Read the file at the referenced `.scratch/` path.

## Wayfinding Operations

Used by `/wayfinder` to manage deep exploratory efforts. The **map** is a file with one child file per ticket:

- **Map**: `.scratch/<effort>/map.md` (containing *Notes*, *Decisions-so-far*, and *Fog*).
- **Child ticket**: `.scratch/<effort>/issues/<NN>-<slug>.md`, numbered from `01`, containing the question or hypothesis. A `Type:` line records the ticket type (`research`, `prototype`, `grilling`, `task`); a `Status:` line records `claimed` or `resolved`.
- **Blocking**: A `Blocked by: <NN>, <NN>` line near the top. A ticket is unblocked when every issue file it lists has status `resolved`.
- **Frontier**: Scan `.scratch/<effort>/issues/` for files that are open, unblocked, and unclaimed. The first in numerical order wins.
- **Claim**: Set `Status: claimed` and save before commencing work.
- **Resolve**: Append the answer under an `## Answer` heading, set `Status: resolved`, and append a context pointer (gist + relative link) to the map's *Decisions-so-far* in `map.md`.
