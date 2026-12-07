# ENS Grid

An infinite, draggable grid of ENS avatars. Pan around to explore names, and click any avatar to open a profile card with their description, links, and socials pulled from ENS records.

Built with Vite + TypeScript, deployed as static assets via Cloudflare Workers. Profile and avatar data comes from [ens-api.gregskril.com](https://ens-api.gregskril.com).

## Local development

```sh
bun install
bun run dev
```

Then open the URL printed by Vite (usually `http://localhost:5173`).

## Build

```sh
bun run build      # type-check + build to ./dist
bun run preview    # preview the production build locally
```

The list of names rendered on the grid lives in `src/names.ts`.

## Removing expired names

`scripts/update-names.ts` drops names from `src/names.ts` that have expired, using the registration and renewal CSVs in [gskril/ens-data](https://github.com/gskril/ens-data). No RPC is needed: each event's purchased duration is recovered from its fee (USD rent by label length, at the day's ETH/USD price), and replaying the events gives each name's expiry.

```sh
git clone --depth 1 https://github.com/gskril/ens-data ../ens-data
bun run update-names                              # uses ../ens-data, today's date
bun run update-names --data path/to/ens-data --as-of 2026-12-31
bun run update-names --check nick.eth,vitalik.eth  # print estimated expiries only
```

Expiries are estimates (the CSVs don't record durations, and fees for names re-registered during the temporary premium window can't be split exactly). Checked against 250 names on the ENS metadata service, about 97% were classified correctly.
