---
title: Read the airspace
description: What the shapes and heights mean, and where the drawing differs from the rule.
---

Each solid runs from the floor of a piece of airspace to its ceiling. A Class B area is drawn
shelf by shelf, so you can look underneath it.

Fills are faint and outlines are strong, because shapes overlap. Drag a layer's opacity to the
right to make it solid.

## Heights

Click a shape for its limits as published. Each has a reference:

| Reference | Measured from |
| --- | --- |
| MSL | Mean sea level |
| AGL | The ground |
| SFC | The surface itself |
| STD | Standard pressure, as in flight levels |
| UNL | No upper limit |

The panel is the one to trust. The drawing has to simplify in three places:

- **Above ground level.** Class B, C, D and E surface airspace tied to an airport uses that
  airport's elevation as the ground. Everything else measured from the ground is drawn from sea
  level, so it sits too low over high terrain.
- **Class E with no ceiling** stops at 17,999 ft, just under Class A.
- **Height is exaggerated**, 8 times at first. Set it to 1× for true proportions.

## Scale

Below zoom 6, airspace is flat on the map. Class E areas the size of a state are only ever an
outline and a faint floor, since a solid would cover everything under it.

Air route traffic control center (ARTCC), flight information region (FIR) and control area (CTA)
boundaries are lines, because their source gives no heights. Military training routes are center
lines.

## Restrictions that come and go

**Temporary flight restrictions** and **SUA scheduled / active now** follow the time slider. The
other special use layers always show the whole area, whether or not it is in use. Click one for its
published hours and, where the FAA has them, its scheduled times.

A flight restriction is an outline until you click it. That loads its notice, and the outline
becomes the areas inside it, each with its own floor and ceiling.

## Aircraft

**Aircraft (ADS-B)** shows live positions from zoom 7. Click one for its trail, which starts when
you switched the layer on: no history is available before that.
