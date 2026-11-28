/**
 * Projection with D9 unwrap. Owner: W6.
 *
 * The math (lon/lat <-> Mercator, world frame, tile bounds, altitude to z with exaggeration and
 * 1/cos(lat)) is already in shared/mercator.ts and re-exported here. W6 adds only what needs
 * scene state, and the tests it owes: round trip including 172E and Guam (lon -216), tile corners
 * at known Mercator coordinates (z=0 whole world, z=1 quadrants).
 */
export * from '../../shared/mercator';
