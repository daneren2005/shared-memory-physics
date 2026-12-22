import { loadFloat32, storeFloat32 } from '@daneren2005/shared-memory-objects/utils/float32-atomics';
import SharedGrid, { sharedBuffer, type SharedGridData } from '../grid/shared-grid';
import { FollowStep, type FollowStepValue } from './follow-path';
import type { Rect } from './nav-grid';
import type { Point } from './path-search';

// What each tile holds. 1 to 8 are steps, indexing FLOW_STEP_X/Y.
export const FLOW_NONE = 0;
export const FLOW_GOAL = 9;
// Beside a goal nothing can stand on: as close as movers get.
export const FLOW_CLOSEST = 10;
export const FLOW_CODE_MASK = 0b1111;
// Set where every neighbour is open too, so a mover can keep its place in the tile rather than file down its middle.
export const FLOW_OPEN_FLAG = 0b10000;
// Set on blocked tiles, whose steps are only for a mover caught inside the blocker.
export const FLOW_BLOCKED_FLAG = 0b100000;

// Straight steps first, then diagonals.
export const FLOW_STEP_X = [0, -1, 1, 0, 0, -1, 1, -1, 1] as const;
export const FLOW_STEP_Y = [0, 0, 0, -1, 1, -1, -1, 1, 1] as const;
export const FLOW_LAST_STRAIGHT = 4;
export const FLOW_LAST_STEP = 8;

const REQUEST_INDEX = 0;
const RESULT_INDEX = 1;
const GOAL_MIN_X_INDEX = 2;
const GOAL_MIN_Y_INDEX = 3;
const GOAL_MAX_X_INDEX = 4;
const GOAL_MAX_Y_INDEX = 5;
const STATE_SIZE = 6;

// A field read halfway through an update can briefly point in a circle, so looking ahead has to stop somewhere.
const MAX_LOOKAHEAD_STEPS = 32;
// In tiles. Float32 positions far from the origin never line up exactly.
const ALIGNED = 1e-3;
// In tiles. Kept between a mover and the wall beside it: one brought exactly flush can round to just inside the wall's
// corner, and physics then never lets it past.
const WALL_CLEARANCE = 0.02;

export interface FlowFieldOptions {
	tilesWide: number
	tilesHigh: number
	cellSize: number
	// Tiles across the biggest mover following this field; it only leads through gaps that wide. Defaults to 1.
	footprint?: number
	// Gate categories in this mask are walls to this field's movers.
	collideMask?: number
	// 8-way steps, never squeezing between two blocked tiles. Defaults to true.
	diagonal?: boolean
}

// Plain so it survives postMessage: send it to a worker and rebuild the field there with `new FlowField(data)`.
export interface FlowFieldData {
	readonly directions: SharedGridData<Uint8Array>
	readonly state: Int32Array
	readonly footprint: number
	readonly collideMask: number
	readonly diagonal: boolean
}

// The way to one goal from every tile, so any number of movers share a single search. FlowFieldSystem fills it in; any
// thread can set the goal or follow it.
export default class FlowField {
	readonly data: FlowFieldData;
	readonly directions: SharedGrid<Uint8Array>;

	constructor(data: FlowFieldData) {
		this.data = data;
		this.directions = new SharedGrid(data.directions);
	}

	static create({ tilesWide, tilesHigh, cellSize, footprint = 1, collideMask = 0, diagonal = true }: FlowFieldOptions): FlowField {
		if(!Number.isInteger(footprint) || footprint <= 0) {
			throw new Error(`FlowField needs a positive whole footprint, got ${footprint}`);
		}
		const directions = SharedGrid.create<Uint8Array>({ width: tilesWide, height: tilesHigh, cellSize, type: Uint8Array });
		const state = new Int32Array(sharedBuffer(STATE_SIZE * Int32Array.BYTES_PER_ELEMENT));
		return new FlowField({ directions: directions.data, state, footprint, collideMask, diagonal });
	}

	// Set for the first time or moved, and not worked out yet. Movers keep following the old goal until it is.
	get pending(): boolean {
		return this.requestId !== Atomics.load(this.data.state, RESULT_INDEX);
	}

	// 0 until a goal is set.
	get requestId(): number {
		return Atomics.load(this.data.state, REQUEST_INDEX);
	}

	get goal(): Rect {
		const { state } = this.data;
		return {
			minX: loadFloat32(state, GOAL_MIN_X_INDEX),
			minY: loadFloat32(state, GOAL_MIN_Y_INDEX),
			maxX: loadFloat32(state, GOAL_MAX_X_INDEX),
			maxY: loadFloat32(state, GOAL_MAX_Y_INDEX),
		};
	}

	setGoal(x: number, y: number): void {
		this.setGoalArea({ minX: x, minY: y, maxX: x, maxY: y });
	}

	// Movers head for whichever part of the area is quickest to reach.
	setGoalArea(area: Rect): void {
		const { state } = this.data;
		storeFloat32(state, GOAL_MIN_X_INDEX, area.minX);
		storeFloat32(state, GOAL_MIN_Y_INDEX, area.minY);
		storeFloat32(state, GOAL_MAX_X_INDEX, area.maxX);
		storeFloat32(state, GOAL_MAX_Y_INDEX, area.maxY);
		// Last, so an update that reads a half-written area is always asked again.
		Atomics.add(state, REQUEST_INDEX, 1);
	}

	// Called by the update once `directions` answers this request.
	settle(requestId: number): void {
		Atomics.store(this.data.state, RESULT_INDEX, requestId);
	}

	// followPath for a field: where a mover centred on (x, y) should head, written into `target`. The target is at least
	// `lookahead` away unless the goal is nearer; pass the distance covered in a step so fast movers are not held up.
	// Beside walls a mover is brought to the middle of its tile unless `size` says it is small enough to fit off-centre,
	// which is what lets a crowd go through a gap several abreast.
	follow(x: number, y: number, lookahead: number, target: Point, size = Infinity): FollowStepValue {
		const { state, footprint } = this.data;
		if(Atomics.load(state, RESULT_INDEX) === 0) {
			return FollowStep.Waiting;
		}
		const { width, height, cellSize, values } = this.data.directions;
		const half = footprint / 2;
		// How far off the middle, in tiles, the mover's box still clears the tiles either side.
		const slack = Math.max(0, half - size / cellSize / 2 - WALL_CLEARANCE);
		const blocked = (tileX: number, tileY: number) =>
			tileX < 0 || tileY < 0 || tileX > width - footprint || tileY > height - footprint || (values[tileY * width + tileX] & FLOW_BLOCKED_FLAG) !== 0;
		let atX = x;
		let atY = y;
		if((x < 0 || y < 0 || x > width * cellSize || y > height * cellSize) && this.findWayIn(x, y, target)) {
			return FollowStep.Waypoint;
		}
		for(let i = 0; i < MAX_LOOKAHEAD_STEPS; i++) {
			const tileX = clamp(Math.round(atX / cellSize - half), 0, width - footprint);
			const tileY = clamp(Math.round(atY / cellSize - half), 0, height - footprint);
			const value = values[tileY * width + tileX];
			const code = value & FLOW_CODE_MASK;
			if(code === FLOW_GOAL) {
				target.x = clamp(atX, loadFloat32(state, GOAL_MIN_X_INDEX), loadFloat32(state, GOAL_MAX_X_INDEX));
				target.y = clamp(atY, loadFloat32(state, GOAL_MIN_Y_INDEX), loadFloat32(state, GOAL_MAX_Y_INDEX));
				return FollowStep.Goal;
			}
			if(code === FLOW_NONE || code === FLOW_CLOSEST) {
				if(i === 0) {
					return FollowStep.Stuck;
				}
				break;
			}

			const stepX = FLOW_STEP_X[code];
			const stepY = FLOW_STEP_Y[code];
			if(value & FLOW_OPEN_FLAG) {
				atX += stepX * cellSize;
				atY += stepY * cellSize;
			} else {
				// How far past the middle of the tile, measured the way each axis is heading.
				const pastX = (atX / cellSize - tileX - half) * (stepX || 1);
				const pastY = (atY / cellSize - tileY - half) * (stepY || 1);
				// Only a side with a wall along the step needs room left: pulling in from an open one sets movers against each other.
				const room = (sideX: number, sideY: number) =>
					size === Infinity || blocked(tileX + sideX, tileY + sideY) || blocked(tileX + sideX + stepX, tileY + sideY + stepY) ? slack : Math.max(slack, 0.5);
				let toX = stepX ? 1 : clamp(pastX, -room(-1, 0), room(1, 0));
				let toY = stepY ? 1 : clamp(pastY, -room(0, -1), room(0, 1));
				// Line up with the step before taking it, or a mover too big for where it is gets pressed into a corner.
				if(code > FLOW_LAST_STRAIGHT) {
					const skew = pastX - pastY;
					const allowed = clamp(skew, -slack * 2, slack * 2);
					if(Math.abs(skew - allowed) > ALIGNED) {
						toX = Math.max(pastX, pastY + allowed);
						toY = toX - allowed;
					} else {
						toX = 1 + allowed / 2;
						toY = 1 - allowed / 2;
					}
				} else if(stepX && Math.abs(pastY - toY) > ALIGNED) {
					toX = pastX + clamp(-pastX, 0, Math.abs(pastY - toY));
				} else if(stepY && Math.abs(pastX - toX) > ALIGNED) {
					toY = pastY + clamp(-pastY, 0, Math.abs(pastX - toX));
				}
				atX = (tileX + half + toX * (stepX || 1)) * cellSize;
				atY = (tileY + half + toY * (stepY || 1)) * cellSize;
			}
			if(Math.hypot(atX - x, atY - y) >= lookahead) {
				break;
			}
		}
		target.x = atX;
		target.y = atY;
		return FollowStep.Waypoint;
	}

	// For a mover off the map level with a wall: along the outside to the nearest edge tile with a way to the goal. False
	// when it can walk straight in, or there is no way in on that side.
	private findWayIn(x: number, y: number, target: Point): boolean {
		const { width, height, cellSize, values } = this.data.directions;
		const { footprint } = this.data;
		const half = footprint / 2;
		const tileX = clamp(Math.round(x / cellSize - half), 0, width - footprint);
		const tileY = clamp(Math.round(y / cellSize - half), 0, height - footprint);
		const leadsIn = (edgeX: number, edgeY: number) => {
			const value = values[edgeY * width + edgeX];
			return (value & FLOW_CODE_MASK) !== FLOW_NONE && !(value & FLOW_BLOCKED_FLAG);
		};
		if(leadsIn(tileX, tileY)) {
			return false;
		}
		const upright = x < 0 || x > width * cellSize;
		const from = upright ? tileY : tileX;
		const last = (upright ? height : width) - footprint;
		for(let away = 1; away <= last; away++) {
			for(const tile of [from - away, from + away]) {
				if(tile >= 0 && tile <= last && leadsIn(upright ? tileX : tile, upright ? tile : tileY)) {
					target.x = upright ? x : (tile + half) * cellSize;
					target.y = upright ? (tile + half) * cellSize : y;
					return true;
				}
			}
		}
		return false;
	}
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}
