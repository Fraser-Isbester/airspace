---
title: Share a view
description: What a link to the map remembers, and how to write one.
---

The part of the address after `#` holds the view. It changes as you move, so copying the address
is all it takes to share it.

```text wrap
https://fraser.isbester.com/labs/airspace/#v=-122.31,47.45,9,0,60&l=class-b,airports,base-relief,outline-states&e=8&m=3d
```

[Open that one](https://fraser.isbester.com/labs/airspace/#v=-122.31,47.45,9,0,60&l=class-b,airports,base-relief,outline-states&e=8&m=3d):
Class B over Seattle, from the south.

| Part | Holds | Left out |
| --- | --- | --- |
| `v` | Longitude, latitude, zoom, bearing, tilt. The last two are optional | The whole country |
| `l` | The [ids of the layers](/labs/airspace/layers/) that are on, with commas. Empty for none, base map included | The layers that are on at start |
| `e` | Exaggeration, 1 to 50 | 8 |
| `m` | `2d` or `3d` | `3d` |
| `t` | `1` for terrain | Off |

Longitudes west of the date line continue past −180, so Guam is near −215.

A link does not hold the time, the altitude range, a layer's opacity or what you had selected.
Parts that are misspelled are ignored.
