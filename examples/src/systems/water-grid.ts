// Fraction of a head difference turned into flow each tick. Waves travel sqrt(this) cells per tick, so it must stay
// well under 1 to be stable.
const FLOW_ACCELERATION = 0.25;
const FLOW_RETENTION = 0.985;
// Momentum-free share of a head difference moved each tick. Kills column-to-column jitter and barely touches long waves.
const FLOW_DIFFUSION = 0.1;
// A full column stores a sliver of extra water whose height stands in for pressure (a "Preissmann slot"). Narrower
// hides less water but slows flow through sealed passages.
const SLOT_WIDTH = 0.1;
// Water shallower than this clings to a ledge instead of flowing off it.
const FILM_DEPTH = 0.05;

export const WATER_TICK_MS = 1000 / 120;

export interface WaterGridData {
	cellsWide: number
	cellsHigh: number
	cellSize: number
	// Shared with the main thread, which only ever reads them: the water worker is the sole writer.
	// How full each cell is of standing water, 0 to 1.
	level: Float32Array
	// Water dropping through each cell.
	falling: Float32Array
	solid: Uint8Array
	// Indexed by the WATER_TOTAL_* constants.
	totals: Float32Array
}

export const WATER_TOTAL_POURED = 0;
export const WATER_TOTAL_DRAINED = 1;

export interface CellRect {
	x: number
	y: number
	width: number
	height: number
}

export type WaterEdit = CellRect & (
	{ kind: 'solid', solid: boolean }
	// `amount` is the total poured in cells of water, split over the open cells of the rect.
	| { kind: 'pour', amount: number }
	| { kind: 'drain' }
);

export interface WaterSample {
	// How much of the box is under water, 0 to 1.
	submerged: number
	// Average horizontal current through the box in world units per second.
	currentX: number
}

// A vertical run of open cells in one column. Heights count cells up from the bottom of the grid.
interface Span {
	column: number
	floor: number
	ceiling: number
	volume: number
	// Net flow to the right through this span last tick, for the current floating things drift on.
	through: number
}

// Where spans in neighbouring columns open onto each other.
interface Opening {
	left: Span
	right: Span
	// Height water has to reach to get through.
	sill: number
	// Momentum carried between ticks.
	flow: number
	// What is due to cross this tick, positive to the right.
	due: number
}

export function createWaterGridData(cellsWide: number, cellsHigh: number, cellSize: number): WaterGridData {
	// Without cross-origin isolation everything runs in-process, so a plain buffer is shared by reference anyway.
	const Buffer = globalThis.crossOriginIsolated ? SharedArrayBuffer : ArrayBuffer;
	const cells = cellsWide * cellsHigh;
	return {
		cellsWide,
		cellsHigh,
		cellSize,
		level: new Float32Array(new Buffer(cells * Float32Array.BYTES_PER_ELEMENT)),
		falling: new Float32Array(new Buffer(cells * Float32Array.BYTES_PER_ELEMENT)),
		solid: new Uint8Array(new Buffer(cells)),
		totals: new Float32Array(new Buffer(2 * Float32Array.BYTES_PER_ELEMENT)),
	};
}

// Side-view water. Standing water is a level per span joined to its neighbours like connected pipes, so pools level
// quickly and pressure carries through U-bends; only water in mid-air is stepped cell by cell.
export default class WaterGrid {
	readonly data: WaterGridData;
	private readonly falling: Float32Array;
	private readonly spanAt: Array<Span | undefined>;
	private spans: Array<Span> = [];
	private openings: Array<Opening> = [];
	private terrainChanged = true;
	private bankedTime = 0;

	constructor(data: WaterGridData) {
		this.data = data;
		this.falling = data.falling.slice();
		this.spanAt = Array.from({ length: data.solid.length });
	}

	// Banks time into fixed ticks so water moves at the same speed whatever step the system runs on.
	advance(elapsedTime: number): void {
		if(this.terrainChanged) {
			this.rebuildSpans();
		}
		this.bankedTime += elapsedTime;
		while(this.bankedTime >= WATER_TICK_MS) {
			this.bankedTime -= WATER_TICK_MS;
			this.flowBetweenSpans();
			this.dropFalling();
		}
		this.publish();
	}

	apply(edit: WaterEdit): void {
		if(edit.kind === 'solid') {
			this.forEachCell(edit, cell => {
				this.data.solid[cell] = edit.solid ? 1 : 0;
			});
			this.terrainChanged = true;
			return;
		}
		if(this.terrainChanged) {
			this.rebuildSpans();
		}

		const { totals } = this.data;
		if(edit.kind === 'pour') {
			const open: Array<number> = [];
			this.forEachCell(edit, cell => {
				if(this.spanAt[cell]) {
					open.push(cell);
				}
			});
			for(const cell of open) {
				this.falling[cell] += edit.amount / open.length;
			}
			totals[WATER_TOTAL_POURED] += open.length > 0 ? edit.amount : 0;
			return;
		}

		// Top row first, so each cell takes the water standing in it before the level below it is touched.
		this.forEachCell(edit, cell => {
			const span = this.spanAt[cell];
			if(!span) {
				return;
			}
			const standing = Math.min(span.volume, Math.max(0, span.floor + span.volume - this.heightOf(cell)));
			span.volume -= standing;
			totals[WATER_TOTAL_DRAINED] += standing + this.falling[cell];
			this.falling[cell] = 0;
		});
	}

	// Reads the water a box in world units is sitting in, into a caller-owned sample.
	sample(x: number, y: number, width: number, height: number, out: WaterSample): void {
		const { cellsWide, cellsHigh, cellSize, level } = this.data;
		const minX = Math.max(0, (x - width / 2) / cellSize);
		const maxX = Math.min(cellsWide, (x + width / 2) / cellSize);
		const minY = Math.max(0, (y - height / 2) / cellSize);
		const maxY = Math.min(cellsHigh, (y + height / 2) / cellSize);
		let water = 0;
		let moved = 0;
		for(let cellY = Math.floor(minY); cellY < maxY; cellY++) {
			for(let cellX = Math.floor(minX); cellX < maxX; cellX++) {
				const cell = cellY * cellsWide + cellX;
				const span = this.spanAt[cell];
				// Water fills a cell from its floor, so weigh only the part of the box below this cell's surface.
				const covered = (Math.min(maxX, cellX + 1) - Math.max(minX, cellX))
					* (Math.min(maxY, cellY + 1) - Math.max(minY, cellY + 1 - level[cell]));
				if(span && covered > 0) {
					water += covered;
					moved += covered * span.through / Math.max(1, span.volume);
				}
			}
		}

		out.submerged = Math.min(1, water * cellSize * cellSize / (width * height));
		out.currentX = water > 0 ? moved / water * cellSize * 1000 / WATER_TICK_MS : 0;
	}

	private flowBetweenSpans(): void {
		for(const span of this.spans) {
			span.through = 0;
		}
		// Every flow is worked out before any water moves; mixing the two amplifies waves in the scan direction.
		for(const opening of this.openings) {
			const { left, right, sill } = opening;
			const push = Math.max(sill, headOf(left)) - Math.max(sill, headOf(right));
			// Full spans are stiffer by 1/SLOT_WIDTH, so they take a proportionally softer push to stay stable.
			const sealed = isFull(left) || isFull(right);
			const stiffness = sealed ? SLOT_WIDTH : 1;
			opening.flow = opening.flow * FLOW_RETENTION + push * FLOW_ACCELERATION * stiffness;
			opening.due = opening.flow + push * FLOW_DIFFUSION * stiffness;
		}
		for(const opening of this.openings) {
			const { left, right, sill, due } = opening;
			const donor = due > 0 ? left : right;
			const receiver = due > 0 ? right : left;
			// Half, because the donor usually has an opening on its other side drawing on the same water.
			const available = Math.max(0, donor.floor + donor.volume - sill - FILM_DEPTH) / 2;
			const amount = Math.min(Math.abs(due), available);
			const moved = due > 0 ? amount : -amount;
			if(moved !== due) {
				opening.flow = moved;
			}
			donor.volume -= amount;
			if(headOf(receiver) < sill) {
				this.falling[this.cellAt(receiver.column, sill)] += amount;
			} else {
				receiver.volume += amount;
			}
			left.through += moved / 2;
			right.through += moved / 2;
		}
	}

	// Bottom row first, so water moves exactly one cell a tick.
	private dropFalling(): void {
		const { cellsWide } = this.data;
		const { falling } = this;
		for(let cell = falling.length - 1; cell >= 0; cell--) {
			const water = falling[cell];
			const span = this.spanAt[cell];
			if(water === 0 || !span) {
				continue;
			}
			falling[cell] = 0;
			if(this.heightOf(cell) <= Math.max(span.floor, span.floor + span.volume)) {
				span.volume += water;
			} else {
				falling[cell + cellsWide] += water;
			}
		}
	}

	// The main thread may be drawing while this runs, so each cell is written once and never cleared first.
	private publish(): void {
		const { data } = this;
		data.falling.set(this.falling);
		for(const span of this.spans) {
			for(let height = span.floor; height < span.ceiling; height++) {
				data.level[this.cellAt(span.column, height)] = Math.max(0, Math.min(1, span.floor + span.volume - height));
			}
		}
	}

	// Digging and building re-cut the columns, so standing water is poured back into cells and gathered up again.
	private rebuildSpans(): void {
		const { cellsWide, cellsHigh, solid, totals } = this.data;
		const water = new Float32Array(solid.length);
		for(const span of this.spans) {
			for(let height = span.floor; height < span.ceiling && height < span.floor + span.volume; height++) {
				// The top cell also carries whatever the span held under pressure.
				const depth = span.floor + span.volume - height;
				water[this.cellAt(span.column, height)] = height === span.ceiling - 1 ? depth : Math.min(1, depth);
			}
		}

		this.terrainChanged = false;
		this.spans = [];
		this.openings = [];
		this.spanAt.fill(undefined);
		let previous: Array<Span> = [];
		for(let column = 0; column < cellsWide; column++) {
			const current: Array<Span> = [];
			let span: Span | undefined;
			// Water caught inside new terrain, carried up to the next open cell above it.
			let displaced = 0;
			for(let height = 0; height < cellsHigh; height++) {
				const cell = this.cellAt(column, height);
				if(solid[cell]) {
					this.data.level[cell] = 0;
					displaced += water[cell] + this.falling[cell];
					this.falling[cell] = 0;
					span = undefined;
					continue;
				}
				if(!span) {
					span = { column, floor: height, ceiling: height, volume: 0, through: 0 };
					current.push(span);
				}
				span.ceiling = height + 1;
				span.volume += water[cell] + displaced;
				displaced = 0;
				this.spanAt[cell] = span;
			}
			totals[WATER_TOTAL_DRAINED] += displaced;

			for(const right of current) {
				for(const left of previous) {
					const sill = Math.max(left.floor, right.floor);
					if(sill < Math.min(left.ceiling, right.ceiling)) {
						this.openings.push({ left, right, sill, flow: 0, due: 0 });
					}
				}
			}
			this.spans.push(...current);
			previous = current;
		}
	}

	private cellAt(column: number, height: number): number {
		return (this.data.cellsHigh - 1 - height) * this.data.cellsWide + column;
	}

	private heightOf(cell: number): number {
		return this.data.cellsHigh - 1 - Math.floor(cell / this.data.cellsWide);
	}

	private forEachCell(rect: CellRect, visit: (cell: number) => void): void {
		const { cellsWide, cellsHigh } = this.data;
		const maxX = Math.min(cellsWide, rect.x + rect.width);
		const maxY = Math.min(cellsHigh, rect.y + rect.height);
		for(let y = Math.max(0, rect.y); y < maxY; y++) {
			for(let x = Math.max(0, rect.x); x < maxX; x++) {
				visit(y * cellsWide + x);
			}
		}
	}
}

function isFull(span: Span): boolean {
	return span.volume > span.ceiling - span.floor;
}

// The height water would stand at if the span were open-topped, which is what drives flow between spans.
function headOf(span: Span): number {
	const capacity = span.ceiling - span.floor;
	return span.volume <= capacity ? span.floor + span.volume : span.ceiling + (span.volume - capacity) / SLOT_WIDTH;
}
