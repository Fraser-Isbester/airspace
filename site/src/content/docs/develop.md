---
title: Run it yourself
description: Start the map on your own machine, and what a deployment needs.
---

You need Node 22 or later.

```sh
git clone https://github.com/Fraser-Isbester/airspace
cd airspace
npm ci
npm run dev
```

Open `http://localhost:8787/labs/airspace/`. Storage is simulated on your machine, and each layer
loads from its real source the first time you look at it.

To work without the network, use the small sample data set from the tests:

```sh
npm run dev -- --var SERVE_FIXTURES:1
```

| Command | What it does |
| --- | --- |
| `npm run dev:web` | The map alone, reloading as you edit. It expects `npm run dev:worker` beside it for data |
| `npm run dev:site` | These docs, reloading as you edit |
| `npm test` | All tests |
| `npm run typecheck` | Types of the Worker, the map and the tests |

## How it fits together

One Cloudflare Worker serves all of `/labs/airspace`: the map, these docs, and the data under
`/labs/airspace/api`.

The browser asks the Worker for one piece of data at a time, such as Class B or one tile of
obstacles. If the Worker has it, it answers at once. If not, it says so, loads that piece in the
background, and the map asks again. Every source is turned into the same shape before it is stored,
so the map does not know one agency's format from another's.

The API is for the map and can change without notice.

## Deploy it

`wrangler.jsonc` is set up for `fraser.isbester.com`: change `routes` first. You also need:

- the Workers Paid plan, since large FAA responses take more processor time than the free plan allows
- an R2 bucket named `airspace-pieces`

Then `npm run build && npx wrangler deploy`. There is nothing to load beforehand.

For NOTAMs, request FAA NMS-API credentials and set them as the Worker secrets `NMS_CLIENT_ID` and
`NMS_CLIENT_SECRET`.
