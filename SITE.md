# Live website source (glutensafe.co.uk)

`site/` is the deployable source for the live GlutenSafe website, synced from the agent
container (`projects/gf-map/site/`). Deploys go to Vercel directly from the container.

**Excluded from git (generated, not source):**
- `site/api/_venues.mjs` — ~180MB venue data blob, rebuilt from `gf.db`; the live site serves
  venues from the Turso edge DB, this is only a legacy fallback.
- `site/_legacy-inline-index.html` — old inline snapshot, superseded.

Hygiene rule: the live site is kept in git. After a site change/deploy, the source here is
re-synced so this repo always reflects what's live (minus the generated data above).
