category: changed
Changelog entries are now one file per PR in `changelog.d/` instead of edits to `CHANGELOG.md`, so pull requests no longer conflict on the changelog. A `changelog fragment` CI job checks it; the train's version PR runs `npm run changelog:assemble -- <version>` before the api-types stamp. Docs-only and bot PRs are exempt.
