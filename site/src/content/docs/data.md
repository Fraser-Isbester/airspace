---
title: Where the data comes from
description: Sources, how fresh each one is, and what is missing.
---

Everything comes from the FAA, NOAA, the U.S. Geological Survey and the Census Bureau, with two
exceptions:

- **Aircraft** are from [adsb.fi](https://adsb.fi/), a network of community receivers.
- **Terrain heights** are from the open Terrain Tiles data set on AWS. Over the United States it is
  derived from the USGS 3D Elevation Program, whose own service is too slow for a map.

FAA charts and most FAA layers are FAA data hosted on Esri ArcGIS Online.
[All layers](/labs/airspace/layers/) names the source of each.

## How fresh it is

| Data | Published | Checked for changes |
| --- | --- | --- |
| Airspace, routes, airports, obstacles | Every 56 days | Every 6 hours |
| Frequencies, towers, jump areas | Every 28 days | Every 6 hours |
| Flight restrictions, special use schedule | Continuously | Every 4 minutes |
| SIGMETs, AIRMETs, center weather advisories | Continuously | Every 2 minutes |
| Aircraft | Continuously | Every 10 seconds |

Data loads when someone first looks at it, then stays cached. The first visit to a layer can
therefore take a while and later ones do not. Base maps, charts, radar and terrain go straight from
their servers to your browser.

**⋯** on a layer shows when its data was fetched.

## What a layer can say

| State | Means |
| --- | --- |
| Green dot | Loaded |
| zoom in to load | Too much to load at this scale |
| partial data | Some of it is missing. The reason follows |
| stale, refreshing | You see the last good copy while a new one loads |
| failed, retrying | The source did not answer. It is tried again after a minute, then less often, up to an hour apart |
| unavailable | Not offered on this site |

## What is missing

These have no official public source that the map can draw:

- Air traffic control sector boundaries
- Controlled firing areas
- ATCAAs, the airspace that air traffic control assigns to the military above 18,000 ft
- Stadium flight restrictions, which are published as text only
- Class E7, over water offshore

General NOTAMs are built, but the FAA gives access only by request, so the layer is unavailable
until it does.
