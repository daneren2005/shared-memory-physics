import { COLLIDABLE_QUERY } from '../../constants';
import { createPhysicsUpdate } from '../../systems/physics-update';
import FlowField, { FLOW_CODE_MASK, FLOW_STEP_X, FLOW_STEP_Y, type FlowFieldOptions } from '../flow-field';
import FlowFieldSearch from '../flow-field-search';
import { FollowStep } from '../follow-path';
import { sweepCost } from '../line-of-sight';
import type NavGrid from '../nav-grid';
import type { Point } from '../path-search';
import { CELL, center, dijkstraCost, gridFrom, randomRows, seededRandom } from './grid-fixtures';
import { bodyBlock, initWorld, stubCallbacks, transformBlock } from './pathfinding-fixtures';

function fieldFor(grid: NavGrid, goal: Point, options: Partial<FlowFieldOptions> = {}) {
	const field = FlowField.create({ tilesWide: grid.tilesWide, tilesHigh: grid.tilesHigh, cellSize: CELL, ...options });
	field.setGoal(goal.x, goal.y);
	const search = new FlowFieldSearch();
	search.fill(grid, field);
	field.settle(field.requestId);
	return { field, search };
}

// Walks straight at whatever the field says, failing if the mover's box would ever overlap a blocker.
function walk(grid: NavGrid, field: FlowField, from: Point, size: number, step = 5, followSize?: number) {
	const target = { x: 0, y: 0 };
	let { x, y } = from;
	for(let i = 0; i < 2000; i++) {
		// No lookahead: it may graze a corner, which physics slides a mover off.
		const result = field.follow(x, y, 0, target, followSize);
		const distance = Math.hypot(target.x - x, target.y - y);
		if(result !== FollowStep.Waypoint && (result !== FollowStep.Goal || distance < 1e-3)) {
			return { result, x, y };
		}
		const share = Math.min(1, step / distance);
		const nextX = x + (target.x - x) * share;
		const nextY = y + (target.y - y) * share;
		expect(sweepCost(grid, x, y, nextX, nextY, size / 2 - 0.05, size / 2 - 0.05)).toBeLessThan(Infinity);
		x = nextX;
		y = nextY;
	}
	throw new Error('Never arrived');
}

describe('FlowField', () => {
	it('waits until a goal is worked out, and stays on the old one while a new one is pending', () => {
		const field = FlowField.create({ tilesWide: 3, tilesHigh: 3, cellSize: CELL });
		const target = { x: 0, y: 0 };
		expect(field.follow(5, 5, 1, target)).toBe(FollowStep.Waiting);
		expect(field.pending).toBe(false);
		field.setGoal(50, 50);
		expect(field.pending).toBe(true);
		expect(field.follow(5, 5, 1, target)).toBe(FollowStep.Waiting);
		new FlowFieldSearch().fill(gridFrom(['...', '...', '...']), field);
		field.settle(field.requestId);
		expect(field.pending).toBe(false);
		field.setGoal(5, 5);
		expect(field.follow(5, 5, 1, target)).toBe(FollowStep.Waypoint);
	});

	it('costs every tile as the reference search does, terrain included', () => {
		const random = seededRandom(7);
		for(let round = 0; round < 25; round++) {
			const grid = gridFrom(randomRows(random, 9, 8, 0.25, true));
			if(grid.isBlocked(4, 4)) {
				continue;
			}
			const { search } = fieldFor(grid, center(4, 4), { diagonal: false });
			for(let i = 0; i < grid.tileCount; i++) {
				const x = i % 9;
				const y = Math.floor(i / 9);
				const expected = grid.isBlocked(x, y) ? Infinity : dijkstraCost(grid, { x, y }, { x: 4, y: 4 });
				if(expected === Infinity) {
					expect(search.costs[i]).toBe(Infinity);
				} else {
					expect(search.costs[i]).toBeCloseTo(expected, 6);
				}
			}
		}
	});

	it('steps downhill from every tile with a way there, never cutting between blockers', () => {
		const random = seededRandom(11);
		for(let round = 0; round < 40; round++) {
			const grid = gridFrom(randomRows(random, 12, 10, 0.3, true));
			const { field, search } = fieldFor(grid, center(6, 5));
			for(let i = 0; i < grid.tileCount; i++) {
				const code = field.directions.data.values[i] & FLOW_CODE_MASK;
				const x = i % 12;
				const y = Math.floor(i / 12);
				if(grid.isBlocked(x, y) || code === 0 || code > 8) {
					continue;
				}
				const nextX = x + FLOW_STEP_X[code];
				const nextY = y + FLOW_STEP_Y[code];
				expect(grid.isBlocked(nextX, nextY) || grid.isBlocked(nextX, y) || grid.isBlocked(x, nextY)).toBe(false);
				expect(search.costs[grid.index(nextX, nextY)]).toBeLessThan(search.costs[i]);
			}
		}
	});

	it.each([[1, CELL], [1, 8], [2, CELL * 2], [2, 40]])('walks a footprint of %i, size %i, to the goal without touching a blocker', (footprint, size) => {
		const grid = gridFrom([
			'..........',
			'..........',
			'..#####...',
			'......#...',
			'......#...',
			'..#...#...',
			'..#####...',
			'..........',
			'..........',
		]);
		const goal = { x: 4.5 * CELL, y: 4.5 * CELL };
		const { field } = fieldFor(grid, goal, { footprint });
		for(const start of [{ x: 9 * CELL, y: 4 * CELL }, { x: 8.1 * CELL, y: 1.2 * CELL }, { x: 1.2 * CELL, y: 8 * CELL }]) {
			for(const followSize of [undefined, size]) {
				const end = walk(grid, field, start, size, 5, followSize);
				expect(end.result).toBe(FollowStep.Goal);
				expect(end.x).toBeCloseTo(goal.x, 1);
				expect(end.y).toBeCloseTo(goal.y, 1);
			}
		}
	});

	it('does not lead a big mover through a gap only small ones fit', () => {
		const grid = gridFrom(['...#...', '...#...', '.......', '...#...']);
		const target = { x: 0, y: 0 };
		expect(fieldFor(grid, center(6, 1)).field.follow(40, 40, 1, target)).toBe(FollowStep.Waypoint);
		expect(fieldFor(grid, center(6, 1), { footprint: 2 }).field.follow(40, 40, 1, target)).toBe(FollowStep.Stuck);
	});

	it('takes the quick road over the short way through mud', () => {
		const { field } = fieldFor(gridFrom(['=====', '=~~~=', '.....']), center(4, 1), { diagonal: false });
		const target = { x: 0, y: 0 };
		const from = center(0, 1);
		field.follow(from.x, from.y, 1, target);
		expect(target).toEqual(center(0, 0));
	});

	it('gathers movers all round a building that is the goal, and says that is as close as they get', () => {
		const grid = gridFrom(['.......', '.......', '..###..', '..###..', '..###..', '.......', '.......']);
		const { field } = fieldFor(grid, center(3, 3));
		for(const from of [center(0, 0), center(6, 0), center(0, 6), center(6, 6)]) {
			const end = walk(grid, field, from, 20);
			expect(end.result).toBe(FollowStep.Stuck);
			expect(Math.max(Math.abs(end.x - 3.5 * CELL), Math.abs(end.y - 3.5 * CELL))).toBeLessThan(CELL * 2.5);
		}
	});

	it('heads for the nearest part of a goal area', () => {
		const grid = gridFrom(['.......', '.......', '.......']);
		const { field } = fieldFor(grid, center(0, 0));
		field.setGoalArea({ minX: 6 * CELL, minY: 0, maxX: 7 * CELL, maxY: 3 * CELL });
		new FlowFieldSearch().fill(grid, field);
		const end = walk(grid, field, center(0, 2), 8);
		expect(grid.tileOf(end.x)).toBe(6);
		expect(end.y).toBeCloseTo(2.5 * CELL, 1);
		// The area stops exactly on the edge of column 7.
		expect(field.directions.get(6, 0) & FLOW_CODE_MASK).toBe(9);
		expect(field.directions.get(5, 0) & FLOW_CODE_MASK).toBe(2);
	});

	it('goes as near as it can to a goal off the map', () => {
		const grid = gridFrom(['....', '....']);
		const { field } = fieldFor(grid, { x: 500, y: 16 });
		const end = walk(grid, field, center(0, 0), 8);
		expect(end.result).toBe(FollowStep.Stuck);
		expect(grid.tileOf(end.x)).toBe(3);
	});

	it('reports a walled-off pocket as cut off but leads out of a blocker built over a mover', () => {
		const grid = gridFrom(['.....', '.###.', '.#.#.', '.###.', '.....']);
		const { field } = fieldFor(grid, center(0, 0));
		const target = { x: 0, y: 0 };
		const pocket = center(2, 2);
		expect(field.follow(pocket.x, pocket.y, 1, target)).toBe(FollowStep.Stuck);
		const inside = center(1, 2);
		expect(field.follow(inside.x, inside.y, 1, target)).toBe(FollowStep.Waypoint);
		expect(target).toEqual(center(0, 2));
	});

	it('leads movers off the map along its edge to the nearest way in', () => {
		const grid = gridFrom(['######', '#....#', '#.##.#', '#.##..', '######', '...###']);
		const { field } = fieldFor(grid, center(1, 1));
		const target = { x: 0, y: 0 };
		const off = { x: 8 * CELL, y: 0.5 * CELL };
		expect(field.follow(off.x, off.y, 1, target)).toBe(FollowStep.Waypoint);
		expect(target).toEqual({ x: off.x, y: 3.5 * CELL });
		expect(field.follow(off.x, 3.5 * CELL, 1, target)).toBe(FollowStep.Waypoint);
		expect(target).toEqual(center(4, 3));
		// Only a cut-off pocket opens onto this side.
		expect(field.follow(0.5 * CELL, 8 * CELL, 1, target)).toBe(FollowStep.Stuck);
	});

	it('keeps movers apart across open ground', () => {
		const grid = gridFrom(['.........', '.........', '.........', '.........']);
		const { field } = fieldFor(grid, center(8, 1));
		const target = { x: 0, y: 0 };
		field.follow(3.1 * CELL, 1.2 * CELL, 1, target);
		expect(target.x).toBeCloseTo(4.1 * CELL);
		expect(target.y).toBeCloseTo(1.2 * CELL);
	});

	it('lets a mover smaller than the tile go through a gap off-centre, as far as it fits', () => {
		const { field } = fieldFor(gridFrom(['#####', '.....', '#####']), center(4, 1));
		const target = { x: 0, y: 0 };
		const middle = 1.5 * CELL;
		field.follow(CELL, middle - 8, 0, target, 8);
		expect(target).toEqual({ x: 2.5 * CELL, y: middle - 8 });
		// Half a tile less half the mover is 12, less a sliver so it never quite touches the wall.
		field.follow(CELL, middle - 15, 0, target, 8);
		expect(target.y).toBeCloseTo(middle - 12 + CELL * 0.02);
		field.follow(CELL, middle - 8, 0, target);
		expect(target.y).toBeCloseTo(middle);
	});

	it('only keeps a small mover clear of the side that has a wall', () => {
		const { field } = fieldFor(gridFrom(['#####', '.....', '.....', '#####']), center(4, 1));
		const target = { x: 0, y: 0 };
		field.follow(CELL, 1.9 * CELL, 0, target, 8);
		expect(target.y).toBeCloseTo(1.9 * CELL);
		field.follow(CELL, 1.05 * CELL, 0, target, 8);
		expect(target.y).toBeCloseTo(1.5 * CELL - 12 + CELL * 0.02);
	});

	it('never leaves a solid mover caught on the corner it is going round', () => {
		const wall = { x: 46, y: 61 };
		const rows = Array.from({ length: 70 }, (_, y) => Array.from({ length: 70 }, (__, x) => x === wall.x && y === wall.y ? '#' : '.').join(''));
		const { field } = fieldFor(gridFrom(rows), center(45, 50));
		const size = 19.2;
		const body = bodyBlock({ category: 1, mask: 1 });
		const middle = center(wall.x, wall.y);
		const obstacle = { entityId: 1, components: { transform: transformBlock(middle.x, middle.y), body } };
		const physics = createPhysicsUpdate();
		const target = { x: 0, y: 0 };
		for(const from of [45.95, 45.8, 45.71]) {
			const mover = { transform: transformBlock(from * CELL, 63.5 * CELL, size, size), velocity: new Float32Array(3), body };
			const { transform, velocity } = mover;
			for(let step = 0; step < 400; step++) {
				field.follow(transform[0], transform[1], 1, target, size);
				const distance = Math.hypot(target.x - transform[0], target.y - transform[1]);
				velocity[0] = (target.x - transform[0]) / distance * 20;
				velocity[1] = (target.y - transform[1]) / distance * 20;
				const world = { ...initWorld(), elapsedTime: 50, tick: step };
				const callbacks = stubCallbacks();
				physics.preRun?.(world, [], { [COLLIDABLE_QUERY]: [obstacle, { entityId: 2, components: mover }] }, callbacks);
				physics(world, 2, mover, {}, callbacks);
			}
			expect(transform[1]).toBeLessThan(wall.y * CELL);
		}
	});

	it('looks past tiles closer than one step', () => {
		const { field } = fieldFor(gridFrom(['..........']), center(9, 0));
		const target = { x: 0, y: 0 };
		field.follow(16, 16, CELL * 2.5, target);
		expect(target).toEqual(center(3, 0));
	});
});
