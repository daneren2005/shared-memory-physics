import { NavGrid } from '@daneren2005/shared-memory-physics';
import type { Rect } from '@daneren2005/shared-memory-physics';
import { MUD_SPEED, obstacleRect, ROAD_SPEED, type Entity } from './pathfinding-scene';
import type Random from './random';
import { GATE_CATEGORY } from './systems/pathfinding-update';
import { setTerrainSpeed } from './systems/terrain';
import type { TerrainData } from './systems/terrain';
import type { Config, ExampleWorld } from './world';

const ROAD_SPACING_TILES = 20;
const MUD_PONDS = 8;
const PLACEMENT_ATTEMPTS = 60;

// The scattered walls, boxes, pillars and doors the pathfinding stress examples walk movers through.
export default class ObstacleField {
	// Every obstacle including doors, for spacing obstacles apart and picking open spots for movers.
	readonly occupied: NavGrid;
	readonly obstacles: Array<{ entity: Entity, rect: Rect }> = [];
	readonly gates = new Set<Entity>();
	private churnTime = 0;

	// `gap` is how many tiles are always left between obstacles.
	constructor(private readonly random: Random, private readonly terrain: TerrainData, private readonly gap = 1) {
		this.occupied = new NavGrid(terrain.tilesWide, terrain.tilesHigh, terrain.cellSize);
	}

	fill(world: ExampleWorld, obstacles: number): void {
		const { random } = this;
		const { tilesWide, tilesHigh } = this.terrain;
		for(let tile = ROAD_SPACING_TILES; tile < tilesHigh; tile += ROAD_SPACING_TILES) {
			this.paint(0, tile - 1, tilesWide - 1, tile, ROAD_SPEED);
		}
		for(let tile = ROAD_SPACING_TILES; tile < tilesWide; tile += ROAD_SPACING_TILES) {
			this.paint(tile - 1, 0, tile, tilesHigh - 1, ROAD_SPEED);
		}
		for(let i = 0; i < MUD_PONDS; i++) {
			const width = Math.floor(random.between(6, 16));
			const height = Math.floor(random.between(5, 12));
			const x = Math.floor(random.between(0, tilesWide - width));
			const y = Math.floor(random.between(0, tilesHigh - height));
			this.paint(x, y, x + width - 1, y + height - 1, MUD_SPEED);
		}
		for(let i = 0; i < obstacles; i++) {
			this.place(world);
		}
	}

	// Swaps obstacles out at `perSecond`, so there are always new ones to path around.
	churn(world: ExampleWorld, elapsedTime: number, perSecond: number): void {
		if(perSecond <= 0) {
			return;
		}
		this.churnTime += elapsedTime;
		const interval = 1000 / perSecond;
		while(this.churnTime >= interval) {
			this.churnTime -= interval;
			this.swap(world);
		}
	}

	openSpot(): { x: number, y: number } {
		const { random, occupied } = this;
		for(let attempt = 0; attempt < PLACEMENT_ATTEMPTS; attempt++) {
			const tileX = Math.floor(random.next() * occupied.tilesWide);
			const tileY = Math.floor(random.next() * occupied.tilesHigh);
			if(!occupied.isBlocked(tileX, tileY)) {
				return { x: occupied.tileCenter(tileX), y: occupied.tileCenter(tileY) };
			}
		}
		return { x: random.between(0, occupied.tilesWide * occupied.cellSize), y: random.between(0, occupied.tilesHigh * occupied.cellSize) };
	}

	private paint(fromX: number, fromY: number, toX: number, toY: number, speed: number): void {
		for(let y = fromY; y <= toY; y++) {
			for(let x = fromX; x <= toX; x++) {
				setTerrainSpeed(this.terrain, x, y, speed);
			}
		}
	}

	private place(world: ExampleWorld): void {
		const { random, occupied } = this;
		const cell = occupied.cellSize;
		for(let attempt = 0; attempt < PLACEMENT_ATTEMPTS; attempt++) {
			const kind = random.next();
			let config: Config;
			let gate = false;
			if(kind < 0.45) {
				const length = Math.floor(random.between(4, 16)) * cell;
				config = random.next() < 0.5 ? { width: length, height: cell } : { width: cell, height: length };
			} else if(kind < 0.7) {
				config = { width: Math.floor(random.between(2, 6)) * cell, height: Math.floor(random.between(2, 6)) * cell };
			} else if(kind < 0.9) {
				config = { radius: Math.floor(random.between(1, 3)) * cell - 2 };
			} else {
				gate = true;
				config = random.next() < 0.5 ? { width: 3 * cell, height: cell } : { width: cell, height: 3 * cell };
			}

			const width = config.radius !== undefined ? config.radius * 2 : config.width ?? cell;
			const height = config.radius !== undefined ? config.radius * 2 : config.height ?? cell;
			const x = Math.floor(random.between(0, occupied.tilesWide)) * cell + width / 2;
			const y = Math.floor(random.between(0, occupied.tilesHigh)) * cell + height / 2;
			const reachX = width / 2 + this.gap * cell;
			const reachY = height / 2 + this.gap * cell;
			const area = occupied.tilesIn({ minX: x - reachX, minY: y - reachY, maxX: x + reachX, maxY: y + reachY });
			if(!occupied.isAreaClear(area.fromX, area.fromY, area.toX - area.fromX + 1, area.toY - area.fromY + 1)) {
				continue;
			}

			const entity = world.loadEntity(gate ? { ...config, x, y, collideCategory: GATE_CATEGORY } : { ...config, x, y, blocksPath: true });
			const rect = obstacleRect(entity);
			occupied.addBlocker(rect);
			this.obstacles.push({ entity, rect });
			if(gate) {
				this.gates.add(entity);
			}
			return;
		}
	}

	private swap(world: ExampleWorld): void {
		if(this.obstacles.length > 0) {
			const index = Math.floor(this.random.next() * this.obstacles.length);
			const [removed] = this.obstacles.splice(index, 1);
			this.occupied.removeBlocker(removed.rect);
			this.gates.delete(removed.entity);
			world.removeEntity(removed.entity);
		}
		this.place(world);
	}
}
