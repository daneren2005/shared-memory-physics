import type { EntityUpdateComponents } from '@daneren2005/shared-memory-ecs';
import { TRANSFORM_HEIGHT_INDEX, TRANSFORM_WIDTH_INDEX, TRANSFORM_X_INDEX, TRANSFORM_Y_INDEX } from '../components/transform-component-constants';
import type NavGrid from './nav-grid';

// Share of a tile that can be covered by movers before it slows anyone down.
const FREE_COVER = 0.25;
// How much of the last measure is kept, so a route is not dropped and taken up again every time the crowd shifts.
const MEMORY = 0.6;

// How much slower each tile is for the movers already on it, as a multiple of its cost.
export default class FlowCrowding {
	multipliers = new Float32Array(0);
	private cover = new Float32Array(0);
	private latest = new Float32Array(0);

	// Whether any tile's multiplier changed.
	measure(grid: NavGrid, movers: Iterable<{ components: EntityUpdateComponents }>, cost: number): boolean {
		const { tilesWide, tilesHigh, cellSize, tileCount } = grid;
		if(this.cover.length !== tileCount) {
			this.multipliers = new Float32Array(tileCount).fill(1);
			this.cover = new Float32Array(tileCount);
			this.latest = new Float32Array(tileCount);
		}
		const { multipliers, cover, latest } = this;
		latest.fill(0);
		let changed = false;
		for(const { components } of movers) {
			const { transform } = components;
			if(!transform) {
				continue;
			}
			const x = Math.floor(transform[TRANSFORM_X_INDEX] / cellSize);
			const y = Math.floor(transform[TRANSFORM_Y_INDEX] / cellSize);
			if(grid.inBounds(x, y)) {
				latest[y * tilesWide + x] += transform[TRANSFORM_WIDTH_INDEX] * transform[TRANSFORM_HEIGHT_INDEX] / (cellSize * cellSize);
			}
		}
		for(let y = 0; y < tilesHigh; y++) {
			for(let x = 0; x < tilesWide; x++) {
				const i = y * tilesWide + x;
				// Averaged with the tiles around it, or a single mover standing in the way would redraw the route.
				let total = 0;
				let tiles = 0;
				for(let nearY = Math.max(0, y - 1); nearY <= Math.min(tilesHigh - 1, y + 1); nearY++) {
					for(let nearX = Math.max(0, x - 1); nearX <= Math.min(tilesWide - 1, x + 1); nearX++) {
						total += latest[nearY * tilesWide + nearX];
						tiles++;
					}
				}
				cover[i] = cover[i] * MEMORY + total / tiles * (1 - MEMORY);
				// Rounded as the array stores it, or it would never compare equal.
				const multiplier = Math.fround(1 + cost * Math.max(0, cover[i] - FREE_COVER));
				if(multiplier !== multipliers[i]) {
					multipliers[i] = multiplier;
					changed = true;
				}
			}
		}
		return changed;
	}
}
