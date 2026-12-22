import type FlowField from './flow-field';
import {
	FLOW_BLOCKED_FLAG,
	FLOW_CLOSEST,
	FLOW_GOAL,
	FLOW_LAST_STEP,
	FLOW_LAST_STRAIGHT,
	FLOW_NONE,
	FLOW_OPEN_FLAG,
	FLOW_STEP_X,
	FLOW_STEP_Y,
} from './flow-field';
import MinHeap from './min-heap';
import type NavGrid from './nav-grid';
import type { Rect } from './nav-grid';

// The step back the way a search came: 1-2, 3-4, 5-8 and 6-7 are opposites.
const OPPOSITE = [0, 2, 1, 4, 3, 8, 7, 6, 5] as const;

export interface FlowFieldFillOptions {
	goal?: Rect
	multipliers?: Float32Array
}

// Dijkstra outward from the goal, costing steps as GridAStar does. As there, a mover is placed by the top-left tile of
// its footprint. Scratch is reused, so one instance can fill any number of fields of the same size.
export default class FlowFieldSearch {
	// Time-weighted distance to the goal from each tile, Infinity where there is no way. Valid until the next search.
	costs = new Float64Array(0);
	private readonly heap = new MinHeap(1024);
	private directions = new Uint8Array(0);
	private open = new Uint8Array(0);
	private stepCosts = new Float64Array(0);
	private queue = new Int32Array(0);

	// `goal` stands in for the field's own, and `multipliers` scales each tile's cost.
	fill(grid: NavGrid, field: FlowField, { goal = field.goal, multipliers }: FlowFieldFillOptions = {}): void {
		this.prepare(grid, field.data.footprint, multipliers);
		this.seed(grid, goal, field.data.footprint);
		this.spread(grid, field.data.diagonal);
		this.leadOutOfBlockers(grid);
		this.flagTiles(grid);
		field.directions.publish(this.directions);
	}

	private prepare(grid: NavGrid, footprint: number, multipliers: Float32Array | undefined): void {
		const count = grid.tileCount;
		if(this.costs.length !== count) {
			this.costs = new Float64Array(count);
			this.directions = new Uint8Array(count);
			this.open = new Uint8Array(count);
			this.stepCosts = new Float64Array(count);
			this.queue = new Int32Array(count);
		}
		this.costs.fill(Infinity);
		this.directions.fill(FLOW_NONE);
		for(let y = 0; y < grid.tilesHigh; y++) {
			for(let x = 0; x < grid.tilesWide; x++) {
				const i = grid.index(x, y);
				const open = footprint === 1 ? !grid.isBlocked(x, y) : grid.isAreaClear(x, y, footprint, footprint);
				this.open[i] = open ? 1 : 0;
				this.stepCosts[i] = open ? footprintCost(grid, x, y, footprint) * (multipliers?.[i] ?? 1) : 0;
			}
		}
	}

	private isOpen(grid: NavGrid, x: number, y: number): boolean {
		return grid.inBounds(x, y) && this.open[grid.index(x, y)] === 1;
	}

	// Starts from every open tile of the goal, or the ring of tiles nearest to it when it has none (it is a building).
	private seed(grid: NavGrid, goal: Rect, footprint: number): void {
		const maxX = grid.tilesWide - footprint;
		const maxY = grid.tilesHigh - footprint;
		const first = (world: number) => Math.round(world / grid.cellSize - footprint / 2);
		const last = (world: number) => Math.ceil(world / grid.cellSize - footprint / 2 - 0.5);
		const fromX = first(goal.minX);
		const fromY = first(goal.minY);
		const toX = Math.max(fromX, last(goal.maxX));
		const toY = Math.max(fromY, last(goal.maxY));
		const onMap = toX >= 0 && toY >= 0 && fromX <= maxX && fromY <= maxY;
		const left = clamp(fromX, 0, maxX);
		const top = clamp(fromY, 0, maxY);
		const right = clamp(toX, 0, maxX);
		const bottom = clamp(toY, 0, maxY);

		this.heap.clear();
		const add = (x: number, y: number, code: number) => {
			if(this.isOpen(grid, x, y)) {
				const i = grid.index(x, y);
				this.costs[i] = 0;
				this.directions[i] = code;
				this.heap.push(i, 0);
			}
		};
		for(let y = top; y <= bottom; y++) {
			for(let x = left; x <= right; x++) {
				add(x, y, onMap ? FLOW_GOAL : FLOW_CLOSEST);
			}
		}
		const furthest = Math.max(grid.tilesWide, grid.tilesHigh);
		for(let ring = 1; ring <= furthest && this.heap.size === 0; ring++) {
			for(let y = top - ring; y <= bottom + ring; y++) {
				const edge = y === top - ring || y === bottom + ring;
				for(let x = left - ring; x <= right + ring; x += edge ? 1 : right - left + ring * 2) {
					add(x, y, FLOW_CLOSEST);
				}
			}
		}
	}

	private spread(grid: NavGrid, diagonal: boolean): void {
		const { costs, directions, stepCosts, heap } = this;
		const width = grid.tilesWide;
		const settled = this.queue.fill(0);
		const lastStep = diagonal ? FLOW_LAST_STEP : FLOW_LAST_STRAIGHT;
		for(let current = heap.pop(); current !== -1; current = heap.pop()) {
			if(settled[current]) {
				continue;
			}
			settled[current] = 1;
			const x = current % width;
			const y = (current - x) / width;
			// A mover pays for the tile it steps onto, which walking backwards from the goal is this one.
			const straight = costs[current] + stepCosts[current];
			const across = costs[current] + stepCosts[current] * Math.SQRT2;
			for(let step = 1; step <= lastStep; step++) {
				const nextX = x + FLOW_STEP_X[step];
				const nextY = y + FLOW_STEP_Y[step];
				if(!this.isOpen(grid, nextX, nextY)) {
					continue;
				}
				const isDiagonal = step > FLOW_LAST_STRAIGHT;
				if(isDiagonal && !(this.isOpen(grid, nextX, y) && this.isOpen(grid, x, nextY))) {
					continue;
				}
				const next = grid.index(nextX, nextY);
				const cost = isDiagonal ? across : straight;
				if(cost < costs[next]) {
					costs[next] = cost;
					directions[next] = OPPOSITE[step];
					heap.push(next, cost);
				}
			}
		}
	}

	// Physics lets a mover walk out of a body built over it, so blocked tiles lead to the nearest open ground that has a
	// way to the goal. Only through other blocked tiles: a walled-off pocket must still read as cut off.
	private leadOutOfBlockers(grid: NavGrid): void {
		const { costs, directions, open, queue } = this;
		const width = grid.tilesWide;
		let tail = 0;
		const visit = (from: number) => {
			const x = from % width;
			const y = (from - x) / width;
			for(let step = 1; step <= FLOW_LAST_STRAIGHT; step++) {
				const nextX = x + FLOW_STEP_X[step];
				const nextY = y + FLOW_STEP_Y[step];
				if(!grid.inBounds(nextX, nextY)) {
					continue;
				}
				const next = grid.index(nextX, nextY);
				if(!open[next] && directions[next] === FLOW_NONE) {
					directions[next] = OPPOSITE[step];
					queue[tail++] = next;
				}
			}
		};
		for(let i = 0; i < costs.length; i++) {
			if(costs[i] < Infinity) {
				visit(i);
			}
		}
		for(let head = 0; head < tail; head++) {
			visit(queue[head]);
		}
	}

	private flagTiles(grid: NavGrid): void {
		const { directions, open } = this;
		for(let i = 0; i < open.length; i++) {
			if(!open[i]) {
				directions[i] |= FLOW_BLOCKED_FLAG;
			}
		}
		const width = grid.tilesWide;
		for(let y = 1; y < grid.tilesHigh - 1; y++) {
			for(let x = 1; x < width - 1; x++) {
				const i = y * width + x;
				if(open[i] && open[i - 1] && open[i + 1] && open[i - width - 1] && open[i - width] && open[i - width + 1]
					&& open[i + width - 1] && open[i + width] && open[i + width + 1]) {
					directions[i] |= FLOW_OPEN_FLAG;
				}
			}
		}
	}
}

function footprintCost(grid: NavGrid, tileX: number, tileY: number, footprint: number): number {
	let total = 0;
	for(let y = tileY; y < tileY + footprint; y++) {
		for(let x = tileX; x < tileX + footprint; x++) {
			total += grid.cost(x, y);
		}
	}
	return total / (footprint * footprint);
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}
