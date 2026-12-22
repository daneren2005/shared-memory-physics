import { setNavigationTerrainSpeed } from '@daneren2005/shared-memory-physics';
import type { NavigationState } from '@daneren2005/shared-memory-physics';
import type { TerrainData } from './terrain';

// An object because an init result is re-assigned onto a fresh world each run; a plain number would reset.
export interface TerrainSync {
	version: number
}

// Copies the painted speeds into a system's own nav grids when they have changed since its last run.
export function syncTerrain(navigation: NavigationState, terrain: TerrainData | undefined, sync: TerrainSync | undefined): void {
	if(!terrain || !sync) {
		return;
	}
	const version = Atomics.load(terrain.version, 0);
	if(version === sync.version) {
		return;
	}
	sync.version = version;
	for(let y = 0; y < terrain.tilesHigh; y++) {
		for(let x = 0; x < terrain.tilesWide; x++) {
			setNavigationTerrainSpeed(navigation, x, y, terrain.speeds[y * terrain.tilesWide + x]);
		}
	}
}
