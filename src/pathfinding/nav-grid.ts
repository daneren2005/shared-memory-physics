// World-space axis-aligned box. Edges are exclusive, so a blocker ending exactly on a tile edge stays out of the next tile.
export interface Rect {
	minX: number
	minY: number
	maxX: number
	maxY: number
}

export interface TileRange {
	fromX: number
	fromY: number
	toX: number
	toY: number
}

const NO_REGION = 0;
const OPEN_GROUND = 0;
const DEFAULT_OPEN_GROUND_SPEED = 1;
const NO_TILES: TileRange = { fromX: Infinity, fromY: Infinity, toX: -Infinity, toY: -Infinity };

// Only used within one rebuild, so every grid shares it.
let floodQueue = new Int32Array(0);

// Walkability and terrain cost per square tile, with (0, 0) the map's top-left corner. Blockers are counted rather
// than flagged so overlapping blockers can be removed in any order.
export default class NavGrid {
	readonly tilesWide: number;
	readonly tilesHigh: number;
	readonly cellSize: number;
	private blockers: Uint16Array;
	// OPEN_GROUND for tiles with no speed of their own, which go at openSpeed.
	private speeds: Float32Array;
	private openSpeed = DEFAULT_OPEN_GROUND_SPEED;
	// Fastest speed set on any tile. Only ever raised, so the search heuristic stays admissible after a fast road is
	// repaved as mud.
	private fastestSpeed = 0;
	// 4-connected open areas, rebuilt lazily after a blocker may have split one. A diagonal step needs both orthogonal tiles open,
	// so it never joins two regions.
	private regions: Int32Array;
	private regionsDirty = true;
	// Union-find over region ids, so opening a tile can join regions without a rebuild. A root is its own parent.
	private regionParents: Array<number> = [NO_REGION];
	private costs: Float64Array;
	private fastRange: TileRange = { ...NO_TILES };
	private terrainDirty = true;
	private changes = 0;

	constructor(tilesWide: number, tilesHigh: number, cellSize: number) {
		if(!Number.isInteger(tilesWide) || !Number.isInteger(tilesHigh) || tilesWide <= 0 || tilesHigh <= 0) {
			throw new Error(`NavGrid needs a positive whole number of tiles, got ${tilesWide}x${tilesHigh}`);
		}
		if(!(cellSize > 0)) {
			throw new Error(`NavGrid needs a positive cell size, got ${cellSize}`);
		}
		this.tilesWide = tilesWide;
		this.tilesHigh = tilesHigh;
		this.cellSize = cellSize;
		this.blockers = new Uint16Array(tilesWide * tilesHigh);
		this.speeds = new Float32Array(tilesWide * tilesHigh);
		this.regions = new Int32Array(tilesWide * tilesHigh);
		this.costs = new Float64Array(tilesWide * tilesHigh);
	}

	clone(): NavGrid {
		const copy = new NavGrid(this.tilesWide, this.tilesHigh, this.cellSize);
		copy.blockers.set(this.blockers);
		copy.speeds.set(this.speeds);
		copy.openSpeed = this.openSpeed;
		copy.fastestSpeed = this.fastestSpeed;
		return copy;
	}

	get tileCount(): number {
		return this.tilesWide * this.tilesHigh;
	}

	// Goes up whenever a blocker or terrain speed changes.
	get version(): number {
		return this.changes;
	}

	get maxSpeed(): number {
		return Math.max(this.fastestSpeed, this.openSpeed);
	}

	inBounds(tileX: number, tileY: number): boolean {
		return tileX >= 0 && tileY >= 0 && tileX < this.tilesWide && tileY < this.tilesHigh;
	}

	index(tileX: number, tileY: number): number {
		return tileY * this.tilesWide + tileX;
	}

	tileOf(world: number): number {
		return Math.floor(world / this.cellSize);
	}

	tileCenter(tile: number): number {
		return (tile + 0.5) * this.cellSize;
	}

	// Off the map counts as blocked.
	isBlocked(tileX: number, tileY: number): boolean {
		return !this.inBounds(tileX, tileY) || this.blockers[this.index(tileX, tileY)] > 0;
	}

	isAreaClear(tileX: number, tileY: number, tilesWide: number, tilesHigh: number): boolean {
		if(!this.inBounds(tileX, tileY) || !this.inBounds(tileX + tilesWide - 1, tileY + tilesHigh - 1)) {
			return false;
		}
		for(let y = tileY; y < tileY + tilesHigh; y++) {
			for(let x = tileX; x < tileX + tilesWide; x++) {
				if(this.blockers[this.index(x, y)] > 0) {
					return false;
				}
			}
		}
		return true;
	}

	blockerCount(tileX: number, tileY: number): number {
		return this.inBounds(tileX, tileY) ? this.blockers[this.index(tileX, tileY)] : 0;
	}

	// The tiles a rect has area in, clamped to the map; empty (toX < fromX) for a rect with no area or off the map.
	tilesIn(rect: Rect): TileRange {
		if(!(rect.maxX > rect.minX) || !(rect.maxY > rect.minY)) {
			return { fromX: 0, fromY: 0, toX: -1, toY: -1 };
		}
		return {
			fromX: Math.max(0, Math.floor(rect.minX / this.cellSize)),
			fromY: Math.max(0, Math.floor(rect.minY / this.cellSize)),
			toX: Math.min(this.tilesWide - 1, Math.ceil(rect.maxX / this.cellSize) - 1),
			toY: Math.min(this.tilesHigh - 1, Math.ceil(rect.maxY / this.cellSize) - 1),
		};
	}

	addBlocker(rect: Rect): void {
		const range = this.tilesIn(rect);
		for(let y = range.fromY; y <= range.toY; y++) {
			for(let x = range.fromX; x <= range.toX; x++) {
				const i = this.index(x, y);
				if(this.blockers[i] < 0xFFFF && ++this.blockers[i] === 1) {
					this.closeTile(x, y, i);
				}
			}
		}
		this.changes++;
	}

	// Must be given the same rect that was added.
	removeBlocker(rect: Rect): void {
		const range = this.tilesIn(rect);
		for(let y = range.fromY; y <= range.toY; y++) {
			for(let x = range.fromX; x <= range.toX; x++) {
				const i = this.index(x, y);
				if(this.blockers[i] > 0 && --this.blockers[i] === 0) {
					this.openTile(x, y, i);
				}
			}
		}
		this.changes++;
	}

	// A multiplier on walking speed: 1.5 for a road, 0.5 for mud. Undefined puts the tile back to open ground.
	setTerrainSpeed(tileX: number, tileY: number, speed: number | undefined): void {
		if(speed !== undefined) {
			assertSpeed(speed);
		}
		if(!this.inBounds(tileX, tileY)) {
			return;
		}
		const i = this.index(tileX, tileY);
		const previous = this.speeds[i];
		this.speeds[i] = speed ?? OPEN_GROUND;
		if(this.speeds[i] !== previous) {
			this.changes++;
			if(this.blockers[i] === 0) {
				this.costs[i] = this.cost(tileX, tileY);
			}
			if(this.speeds[i] > this.openSpeed) {
				this.includeFastTile(tileX, tileY);
			}
		}
		this.fastestSpeed = Math.max(this.fastestSpeed, this.speeds[i]);
	}

	get openGroundSpeed(): number {
		return this.openSpeed;
	}

	// The speed of every tile not given one of its own, so weather can slow a whole map without a write per tile.
	setOpenGroundSpeed(speed: number): void {
		assertSpeed(speed);
		if(speed !== this.openSpeed) {
			this.openSpeed = speed;
			this.terrainDirty = true;
			this.changes++;
		}
	}

	terrainSpeed(tileX: number, tileY: number): number {
		return this.inBounds(tileX, tileY) ? this.speeds[this.index(tileX, tileY)] || this.openSpeed : this.openSpeed;
	}

	// Time-weighted cost of crossing a tile edge to edge.
	cost(tileX: number, tileY: number): number {
		return this.cellSize / (this.speeds[this.index(tileX, tileY)] || this.openSpeed);
	}

	// 0 for a blocked or off-map tile.
	region(tileX: number, tileY: number): number {
		if(!this.inBounds(tileX, tileY)) {
			return NO_REGION;
		}
		if(this.regionsDirty) {
			this.rebuildRegions();
		}
		return this.rootOf(this.regions[this.index(tileX, tileY)]);
	}

	// Cost of stepping onto each tile, by index; Infinity for a blocked one. Live, so read it afresh for every search and
	// never write to it.
	stepCosts(): Float64Array {
		this.refreshTerrain();
		return this.costs;
	}

	// Bounds every tile quicker than open ground, or is empty (toX < fromX). May be loose: it only shrinks when the open
	// ground speed changes.
	fastTiles(): Readonly<TileRange> {
		this.refreshTerrain();
		return this.fastRange;
	}

	// Runs `read` as if these blockers, all added earlier, were gone. Cheaper than removing and adding them back, which
	// can rebuild every region. `read` must not change the grid.
	withoutBlockers<T>(rects: ReadonlyArray<Rect>, read: () => T): T {
		if(rects.length === 0) {
			return read();
		}
		if(this.regionsDirty) {
			this.rebuildRegions();
		}
		const parents = this.regionParents.slice();
		rects.forEach(rect => this.removeBlocker(rect));
		const regionsIntact = !this.regionsDirty;
		try {
			return read();
		} finally {
			// Regions are put back below, so blocking the tiles again must not work them out afresh.
			this.regionsDirty = true;
			rects.forEach(rect => this.addBlocker(rect));
			for(const rect of rects) {
				const range = this.tilesIn(rect);
				for(let y = range.fromY; y <= range.toY; y++) {
					this.regions.fill(NO_REGION, this.index(range.fromX, y), this.index(range.toX, y) + 1);
				}
			}
			this.regionParents = parents;
			this.regionsDirty = !regionsIntact;
		}
	}

	private refreshTerrain(): void {
		if(!this.terrainDirty) {
			return;
		}
		this.terrainDirty = false;
		this.fastRange = { ...NO_TILES };
		for(let y = 0, i = 0; y < this.tilesHigh; y++) {
			for(let x = 0; x < this.tilesWide; x++, i++) {
				this.costs[i] = this.blockers[i] > 0 ? Infinity : this.cellSize / (this.speeds[i] || this.openSpeed);
				if(this.speeds[i] > this.openSpeed) {
					this.includeFastTile(x, y);
				}
			}
		}
	}

	private includeFastTile(x: number, y: number): void {
		const range = this.fastRange;
		range.fromX = Math.min(range.fromX, x);
		range.fromY = Math.min(range.fromY, y);
		range.toX = Math.max(range.toX, x);
		range.toY = Math.max(range.toY, y);
	}

	// Joins the regions around a tile that just opened.
	private openTile(x: number, y: number, i: number): void {
		this.costs[i] = this.cellSize / (this.speeds[i] || this.openSpeed);
		if(this.regionsDirty) {
			return;
		}
		let region = NO_REGION;
		for(const neighbor of [this.region(x - 1, y), this.region(x + 1, y), this.region(x, y - 1), this.region(x, y + 1)]) {
			if(region === NO_REGION) {
				region = neighbor;
			} else if(neighbor !== NO_REGION) {
				this.regionParents[this.rootOf(neighbor)] = this.rootOf(region);
			}
		}
		if(region === NO_REGION) {
			region = this.regionParents.length;
			this.regionParents.push(region);
			// A blocker coming and going leaves unused regions behind; start over before they outgrow the grid.
			this.regionsDirty = region > this.tileCount;
		}
		this.regions[i] = region;
	}

	// Only a tile whose open neighbours no longer meet around it can split a region, and only that needs a rebuild.
	private closeTile(x: number, y: number, i: number): void {
		this.costs[i] = Infinity;
		if(this.regionsDirty) {
			return;
		}
		this.regions[i] = NO_REGION;
		const west = !this.isBlocked(x - 1, y);
		const east = !this.isBlocked(x + 1, y);
		const north = !this.isBlocked(x, y - 1);
		const south = !this.isBlocked(x, y + 1);
		const sides = Number(west) + Number(east) + Number(north) + Number(south);
		const joined = Number(north && east && !this.isBlocked(x + 1, y - 1)) + Number(east && south && !this.isBlocked(x + 1, y + 1)) +
			Number(south && west && !this.isBlocked(x - 1, y + 1)) + Number(west && north && !this.isBlocked(x - 1, y - 1));
		this.regionsDirty = sides - joined > 1;
	}

	private rootOf(region: number): number {
		const parents = this.regionParents;
		while(parents[region] !== region) {
			parents[region] = parents[parents[region]];
			region = parents[region];
		}
		return region;
	}

	private rebuildRegions(): void {
		const { regions, blockers, tilesWide, tileCount } = this;
		regions.fill(NO_REGION);
		if(floodQueue.length < tileCount) {
			floodQueue = new Int32Array(tileCount);
		}
		const queue = floodQueue;
		const lastRow = tileCount - tilesWide;
		const parents = [NO_REGION];
		for(let start = 0; start < tileCount; start++) {
			if(regions[start] !== NO_REGION || blockers[start] > 0) {
				continue;
			}
			const region = parents.length;
			parents.push(region);
			regions[start] = region;
			let head = 0;
			let tail = 0;
			queue[tail++] = start;
			while(head < tail) {
				const i = queue[head++];
				const x = i % tilesWide;
				if(x > 0 && regions[i - 1] === NO_REGION && blockers[i - 1] === 0) {
					regions[i - 1] = region;
					queue[tail++] = i - 1;
				}
				if(x < tilesWide - 1 && regions[i + 1] === NO_REGION && blockers[i + 1] === 0) {
					regions[i + 1] = region;
					queue[tail++] = i + 1;
				}
				if(i >= tilesWide && regions[i - tilesWide] === NO_REGION && blockers[i - tilesWide] === 0) {
					regions[i - tilesWide] = region;
					queue[tail++] = i - tilesWide;
				}
				if(i < lastRow && regions[i + tilesWide] === NO_REGION && blockers[i + tilesWide] === 0) {
					regions[i + tilesWide] = region;
					queue[tail++] = i + tilesWide;
				}
			}
		}
		this.regionParents = parents;
		this.regionsDirty = false;
	}
}

function assertSpeed(speed: number): void {
	if(!(speed > 0) || !Number.isFinite(speed)) {
		throw new Error(`Terrain speed must be a positive finite number, got ${speed}`);
	}
}
