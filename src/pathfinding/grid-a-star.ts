import MinHeap from './min-heap';
import type NavGrid from './nav-grid';
import { PathStatus, type PathRequest, type PathResult, type PathSearch, type PathStatusValue, type Point } from './path-search';
import { smoothPath } from './smooth-path';
import { sweepCost } from './line-of-sight';
import { FULL_SPEED_COVERAGE } from './terrain-blend';

export interface GridAStarOptions {
	// 8-way movement. Diagonals never squeeze between two blocked tiles. Defaults to 4-way.
	diagonal?: boolean
	// Tiles expanded before giving up with an Incomplete path.
	maxIterations?: number
	smooth?: boolean
	// Extra room a smoothed shortcut must leave around blockers and the map edge. Defaults to 0: physics slides a mover
	// off a corner it grazes.
	clearance?: number
	// How far (in tiles) a blocked start or goal is moved to find open ground.
	relocateRadius?: number
	// Smoothing times shortcuts by blendedSpeed with this threshold; it should match how the game moves walkers.
	fullSpeedCoverage?: number
}

const DEFAULT_MAX_ITERATIONS = 50_000;
const DEFAULT_CLEARANCE = 0;
const DEFAULT_RELOCATE_RADIUS = 16;

interface Anchor {
	x: number
	y: number
}

// A* over tiles. A mover is placed by the top-left tile of its footprint (its "anchor"), so a mover bigger than a tile
// only visits anchors where its whole footprint is open. Scratch arrays are reused across searches and stamped rather
// than cleared, so a search only pays for the tiles it touches.
export default class GridAStar implements PathSearch {
	private readonly diagonal: boolean;
	private readonly maxIterations: number;
	private readonly smooth: boolean;
	private readonly clearance: number;
	private readonly relocateRadius: number;
	private readonly fullSpeedCoverage: number;
	private readonly heap = new MinHeap(256);
	private cost = new Float64Array(0);
	private parent = new Int32Array(0);
	// The stamp of the last search to reach a tile, or that plus one once it is closed. Stamps go up in twos.
	private visited = new Uint32Array(0);
	private areaCosts = new Float64Array(0);
	private areaSeen = new Uint32Array(0);
	private stamp = 0;
	// What estimate() needs to know of the search under way.
	private goalX = 0;
	private goalY = 0;
	private openTile = 0;
	private fastTile = 0;
	private hasFast = false;
	private fastFromX = 0;
	private fastFromY = 0;
	private fastToX = 0;
	private fastToY = 0;
	private fastToGoal = 0;

	constructor(options: GridAStarOptions = {}) {
		this.diagonal = options.diagonal ?? false;
		this.maxIterations = options.maxIterations ?? DEFAULT_MAX_ITERATIONS;
		this.smooth = options.smooth ?? true;
		this.clearance = options.clearance ?? DEFAULT_CLEARANCE;
		this.relocateRadius = options.relocateRadius ?? DEFAULT_RELOCATE_RADIUS;
		this.fullSpeedCoverage = options.fullSpeedCoverage ?? FULL_SPEED_COVERAGE;
	}

	findPath(grid: NavGrid, request: PathRequest): PathResult {
		const cell = grid.cellSize;
		const tilesWide = Math.max(1, Math.ceil(request.agentWidth / cell - 1e-9));
		const tilesHigh = Math.max(1, Math.ceil(request.agentHeight / cell - 1e-9));
		if(tilesWide > grid.tilesWide || tilesHigh > grid.tilesHigh) {
			return { status: PathStatus.Unreachable, points: [], iterations: 0 };
		}
		const anchorOf = (x: number, y: number): Anchor => ({
			x: Math.round((x - tilesWide * cell / 2) / cell),
			y: Math.round((y - tilesHigh * cell / 2) / cell),
		});
		const onMap = (anchor: Anchor): Anchor => ({
			x: clamp(anchor.x, 0, grid.tilesWide - tilesWide),
			y: clamp(anchor.y, 0, grid.tilesHigh - tilesHigh),
		});
		const centerOf = (anchor: Anchor): Point => ({ x: (anchor.x + tilesWide / 2) * cell, y: (anchor.y + tilesHigh / 2) * cell });

		const start = this.relocate(grid, onMap(anchorOf(request.startX, request.startY)), tilesWide, tilesHigh, request.startX, request.startY, request.goalX, request.goalY);
		// Off the map counts as moved, so an off-map goal is never walked to.
		const requestedGoal = anchorOf(request.goalX, request.goalY);
		const goal = this.relocate(grid, onMap(requestedGoal), tilesWide, tilesHigh, request.goalX, request.goalY, request.startX, request.startY);
		if(!start || !goal || grid.region(start.x, start.y) !== grid.region(goal.x, goal.y)) {
			return { status: PathStatus.Unreachable, points: [], iterations: 0 };
		}
		const goalMoved = goal.x !== requestedGoal.x || goal.y !== requestedGoal.y;

		const search = this.search(grid, start, goal, tilesWide, tilesHigh);
		const polyline: Array<Point> = [{ x: request.startX, y: request.startY }];
		for(const index of this.trace(search.last)) {
			polyline.push(centerOf({ x: index % grid.tilesWide, y: Math.floor(index / grid.tilesWide) }));
		}

		let status: PathStatusValue = search.status;
		if(status === PathStatus.Found) {
			const destination = centerOf(goal);
			if(goalMoved || !Number.isFinite(sweepCost(grid, destination.x, destination.y, request.goalX, request.goalY,
				request.agentWidth / 2, request.agentHeight / 2))) {
				status = PathStatus.Unreachable;
			} else {
				polyline.push({ x: request.goalX, y: request.goalY });
			}
		}

		const halfWidth = request.agentWidth / 2;
		const halfHeight = request.agentHeight / 2;
		const points = this.smooth ? smoothPath(grid, polyline, halfWidth, halfHeight, this.clearance, this.fullSpeedCoverage) : withoutRepeats(polyline);
		return { status, points: points.slice(1), iterations: search.iterations };
	}

	// The open anchor nearest `toward` within relocateRadius rings of `anchor`, ties going to the one nearer `prefer`.
	private relocate(grid: NavGrid, anchor: Anchor, tilesWide: number, tilesHigh: number, towardX: number, towardY: number, preferX: number, preferY: number): Anchor | undefined {
		if(grid.isAreaClear(anchor.x, anchor.y, tilesWide, tilesHigh)) {
			return anchor;
		}
		const cell = grid.cellSize;
		for(let radius = 1; radius <= this.relocateRadius; radius++) {
			let best: Anchor | undefined;
			let bestDistance = Infinity;
			let bestPreference = Infinity;
			for(let y = anchor.y - radius; y <= anchor.y + radius; y++) {
				const edge = y === anchor.y - radius || y === anchor.y + radius;
				for(let x = anchor.x - radius; x <= anchor.x + radius; x += edge ? 1 : radius * 2) {
					if(!grid.isAreaClear(x, y, tilesWide, tilesHigh)) {
						continue;
					}
					const centerX = (x + tilesWide / 2) * cell;
					const centerY = (y + tilesHigh / 2) * cell;
					const distance = Math.hypot(centerX - towardX, centerY - towardY);
					const preference = Math.hypot(centerX - preferX, centerY - preferY);
					if(distance < bestDistance || (distance === bestDistance && preference < bestPreference)) {
						best = { x, y };
						bestDistance = distance;
						bestPreference = preference;
					}
				}
			}
			if(best) {
				return best;
			}
		}
		return undefined;
	}

	private search(grid: NavGrid, start: Anchor, goal: Anchor, tilesWide: number, tilesHigh: number): { status: PathStatusValue, last: number, iterations: number } {
		this.prepare(grid.tileCount);
		const { cost, parent, visited, heap, stamp, diagonal } = this;
		const width = grid.tilesWide;
		const lastX = width - tilesWide;
		const lastY = grid.tilesHigh - tilesHigh;
		const startIndex = grid.index(start.x, start.y);
		const goalIndex = grid.index(goal.x, goal.y);
		const steps = grid.stepCosts();
		// A bigger footprint works out its costs as it goes, into scratch the size of the map.
		const single = tilesWide === 1 && tilesHigh === 1;
		if(!single && this.areaCosts.length !== grid.tileCount) {
			this.areaCosts = new Float64Array(grid.tileCount);
			this.areaSeen = new Uint32Array(grid.tileCount);
		}
		const stepCost = (index: number) => single ? steps[index] : this.areaCost(steps, index, width, tilesWide, tilesHigh);
		this.aim(grid, goal, tilesWide, tilesHigh);

		heap.clear();
		visited[startIndex] = stamp;
		cost[startIndex] = 0;
		parent[startIndex] = -1;
		heap.push(startIndex, this.estimate(start.x, start.y), this.estimate(start.x, start.y));
		let closest = startIndex;
		let closestDistance = this.distance(start.x - goal.x, start.y - goal.y);
		let iterations = 0;

		while(heap.size > 0) {
			const current = heap.pop();
			if(visited[current] === stamp + 1) {
				continue;
			}
			if(current === goalIndex) {
				return { status: PathStatus.Found, last: current, iterations };
			}
			if(iterations >= this.maxIterations) {
				return { status: PathStatus.Incomplete, last: closest, iterations };
			}
			visited[current] = stamp + 1;
			iterations++;

			const x = current % width;
			const y = (current - x) / width;
			const spent = cost[current];
			const remaining = this.distance(x - goal.x, y - goal.y);
			if(remaining < closestDistance || (remaining === closestDistance && spent < cost[closest])) {
				closest = current;
				closestDistance = remaining;
			}

			const west = x > 0 ? stepCost(current - 1) : Infinity;
			const east = x < lastX ? stepCost(current + 1) : Infinity;
			const north = y > 0 ? stepCost(current - width) : Infinity;
			const south = y < lastY ? stepCost(current + width) : Infinity;
			this.relax(current, current - 1, x - 1, y, spent + west);
			this.relax(current, current + 1, x + 1, y, spent + east);
			this.relax(current, current - width, x, y - 1, spent + north);
			this.relax(current, current + width, x, y + 1, spent + south);
			if(diagonal) {
				if(west < Infinity && north < Infinity) {
					this.relax(current, current - width - 1, x - 1, y - 1, spent + Math.SQRT2 * stepCost(current - width - 1));
				}
				if(east < Infinity && north < Infinity) {
					this.relax(current, current - width + 1, x + 1, y - 1, spent + Math.SQRT2 * stepCost(current - width + 1));
				}
				if(west < Infinity && south < Infinity) {
					this.relax(current, current + width - 1, x - 1, y + 1, spent + Math.SQRT2 * stepCost(current + width - 1));
				}
				if(east < Infinity && south < Infinity) {
					this.relax(current, current + width + 1, x + 1, y + 1, spent + Math.SQRT2 * stepCost(current + width + 1));
				}
			}
		}

		return { status: PathStatus.Unreachable, last: closest, iterations };
	}

	// `next` is Infinity for a step off the map or into a blocker.
	private relax(from: number, index: number, x: number, y: number, next: number): void {
		if(next === Infinity) {
			return;
		}
		const { stamp, visited } = this;
		const visit = visited[index];
		if(visit === stamp + 1 || (visit === stamp && next >= this.cost[index])) {
			return;
		}
		visited[index] = stamp;
		this.cost[index] = next;
		this.parent[index] = from;
		const remaining = this.estimate(x, y);
		// Ties go to the node nearer the goal, which keeps equal-cost searches narrow.
		this.heap.push(index, next + remaining, remaining);
	}

	// Mean cost of the tiles a footprint covers, so a big mover half on a road is half as quick as one fully on it.
	private areaCost(steps: Float64Array, index: number, width: number, tilesWide: number, tilesHigh: number): number {
		if(this.areaSeen[index] === this.stamp) {
			return this.areaCosts[index];
		}
		let total = 0;
		for(let row = index; row < index + tilesHigh * width; row += width) {
			for(let i = row; i < row + tilesWide; i++) {
				total += steps[i];
			}
		}
		this.areaSeen[index] = this.stamp;
		return this.areaCosts[index] = total / (tilesWide * tilesHigh);
	}

	private aim(grid: NavGrid, goal: Anchor, tilesWide: number, tilesHigh: number): void {
		const fast = grid.fastTiles();
		this.goalX = goal.x;
		this.goalY = goal.y;
		this.hasFast = fast.toX >= fast.fromX;
		this.openTile = grid.cellSize / grid.openGroundSpeed;
		this.fastTile = grid.cellSize / grid.maxSpeed;
		// Anchors whose footprint can take in a fast tile.
		this.fastFromX = fast.fromX - tilesWide + 1;
		this.fastFromY = fast.fromY - tilesHigh + 1;
		this.fastToX = fast.toX;
		this.fastToY = fast.toY;
		this.fastToGoal = this.hasFast ? this.distanceToFast(goal.x, goal.y, 0) : Infinity;
	}

	// The least it could cost to reach the goal: open ground all the way, bar what lies between getting to the fast tiles'
	// bounds and leaving them. Must never overshoot, nor drop by more than a step costs, as closed tiles aren't reopened.
	private estimate(x: number, y: number): number {
		const distance = this.distance(x - this.goalX, y - this.goalY);
		if(!this.hasFast) {
			return distance * this.openTile;
		}
		// Grown by a tile because a step is charged for the tile it enters, so stepping into the bounds is already fast.
		const onOpen = Math.min(distance, this.distanceToFast(x, y, 1) + this.fastToGoal);
		return onOpen * this.openTile + (distance - onOpen) * this.fastTile;
	}

	private distanceToFast(x: number, y: number, grow: number): number {
		return this.distance(
			Math.max(this.fastFromX - grow - x, 0, x - this.fastToX - grow),
			Math.max(this.fastFromY - grow - y, 0, y - this.fastToY - grow),
		);
	}

	// Tiles walked to cover an offset with nothing in the way.
	private distance(offsetX: number, offsetY: number): number {
		const dx = Math.abs(offsetX);
		const dy = Math.abs(offsetY);
		return this.diagonal ? Math.max(dx, dy) + (Math.SQRT2 - 1) * Math.min(dx, dy) : dx + dy;
	}

	// Smoothing only needs the ends of each straight run, which spares it (and the garbage collector) a point per tile.
	private trace(last: number): Array<number> {
		const { parent } = this;
		const tiles: Array<number> = [];
		let next = -1;
		for(let i = last; i !== -1; next = i, i = parent[i]) {
			if(!this.smooth || next === -1 || parent[i] === -1 || i - parent[i] !== next - i) {
				tiles.push(i);
			}
		}
		return tiles.toReversed();
	}

	private prepare(tileCount: number): void {
		if(this.cost.length !== tileCount) {
			this.cost = new Float64Array(tileCount);
			this.parent = new Int32Array(tileCount);
			this.visited = new Uint32Array(tileCount);
			this.areaSeen = new Uint32Array(0);
			this.areaCosts = new Float64Array(0);
			this.stamp = 0;
		}
		this.stamp += 2;
		// Wrapped after ~2 billion searches: stale stamps could then collide, so start clean.
		if(this.stamp >= 0xFFFFFFFE) {
			this.visited.fill(0);
			this.areaSeen.fill(0);
			this.stamp = 2;
		}
	}
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function withoutRepeats(points: Array<Point>): Array<Point> {
	return points.filter((point, i) => i === 0 || point.x !== points[i - 1].x || point.y !== points[i - 1].y);
}