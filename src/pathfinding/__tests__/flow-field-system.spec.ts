import FlowField from '../flow-field';
import FlowFieldSystem from '../flow-field-system';
import { createFlowFieldUpdate } from '../flow-field-update';
import { FollowStep } from '../follow-path';
import { setNavigationTerrainSpeed, type NavigationState } from '../navigation-state';
import { createNavigationWorld } from './pathfinding-fixtures';

const CELL = 10;
const DOOR = 0b10;
const createField = (options = {}) => FlowField.create({ tilesWide: 10, tilesHigh: 10, cellSize: CELL, ...options });
const wallTile = (tileX: number, tileY: number) => ({ x: (tileX + 0.5) * CELL, y: (tileY + 0.5) * CELL, width: CELL, height: CELL });

function follow(field: FlowField, tileX: number, tileY: number) {
	const target = { x: 0, y: 0 };
	const step = field.follow((tileX + 0.5) * CELL, (tileY + 0.5) * CELL, 1, target);
	return { step, x: target.x / CELL - 0.5, y: target.y / CELL - 0.5 };
}

describe('FlowFieldSystem', () => {
	it('works out a field for a world with no movers that was init()ed without being loaded', async () => {
		const world = createNavigationWorld();
		const field = createField();
		const system = new FlowFieldSystem(world, { fields: [field] });
		world.addSystem(system);
		for(let tileY = 0; tileY < 9; tileY++) {
			world.loadEntity({ ...wallTile(5, tileY), blocksPath: true });
		}
		field.setGoal(85, 15);
		await world.init();
		world.update(50);

		expect(field.pending).toBe(false);
		expect(follow(field, 4, 1)).toEqual({ step: FollowStep.Waypoint, x: 4, y: 2 });
		system.destroy();
	});

	it('only redoes a field when its goal, a blocker or the terrain changes', async () => {
		const world = createNavigationWorld();
		let navigation: NavigationState | undefined;
		const updateFunction = createFlowFieldUpdate({
			init: state => {
				navigation = state;
			},
		});
		const field = createField();
		const publish = vi.spyOn(FlowField.prototype, 'settle');
		const system = new FlowFieldSystem(world, { fields: [field], updateFunction });
		world.addSystem(system);
		await world.init();
		const runs = () => {
			publish.mockClear();
			system.run(50);
			return publish.mock.calls.length;
		};

		expect(runs()).toBe(0);
		field.setGoal(85, 15);
		expect(runs()).toBe(1);
		expect(runs()).toBe(0);
		const wall = world.loadEntity({ ...wallTile(5, 1), blocksPath: true });
		expect(runs()).toBe(1);
		expect(follow(field, 4, 1).step).toBe(FollowStep.Waypoint);
		world.removeEntity(wall);
		expect(runs()).toBe(1);
		if(navigation) {
			setNavigationTerrainSpeed(navigation, 3, 3, 2);
			expect(runs()).toBe(1);
			setNavigationTerrainSpeed(navigation, 3, 3, 2);
		}
		expect(runs()).toBe(0);
		publish.mockRestore();
		system.destroy();
	});

	it('gives movers a door stops their own way round it', async () => {
		const world = createNavigationWorld();
		const opener = createField();
		const walker = createField({ collideMask: DOOR });
		const system = new FlowFieldSystem(world, { fields: [opener, walker], updateFunction: createFlowFieldUpdate({ gateCategories: DOOR }) });
		world.addSystem(system);
		for(let tileY = 0; tileY < 10; tileY++) {
			world.loadEntity(tileY === 1 ? { ...wallTile(5, tileY), collideCategory: DOOR } : { ...wallTile(5, tileY), blocksPath: true });
		}
		opener.setGoal(85, 15);
		walker.setGoal(85, 15);
		await world.init();
		system.run(50);

		expect(follow(opener, 4, 1)).toEqual({ step: FollowStep.Waypoint, x: 5, y: 1 });
		expect(follow(walker, 4, 1).step).toBe(FollowStep.Stuck);
		system.destroy();
	});

	it('gathers movers on every side of a building the goal is inside, even off its middle', async () => {
		const world = createNavigationWorld();
		const field = createField();
		const system = new FlowFieldSystem(world, { fields: [field] });
		world.addSystem(system);
		// Tiles 3 to 6 each way, so no tile is its middle.
		world.loadEntity({ x: 50, y: 50, width: 40, height: 40, blocksPath: true });
		field.setGoal(62, 50);
		await world.init();
		system.run(50);
		for(const [tileX, tileY] of [[2, 4], [7, 4], [4, 2], [4, 7]]) {
			expect(follow(field, tileX, tileY).step).toBe(FollowStep.Stuck);
		}
		expect(follow(field, 0, 4)).toMatchObject({ step: FollowStep.Waypoint, x: 1 });
		system.destroy();
	});

	it('sends movers round a crowd in the way, and straight on again once it is ignored', async () => {
		const world = createNavigationWorld();
		const field = createField();
		const system = new FlowFieldSystem(world, { fields: [field], crowd: { required: ['transform', 'velocity'] }, crowdSettings: { cost: 20, interval: 100 } });
		world.addSystem(system);
		// Two ways past a wall down column 5: the near gap at row 4 and the far one at row 8.
		for(let tileY = 0; tileY < 10; tileY++) {
			if(tileY !== 4 && tileY !== 8) {
				world.loadEntity({ ...wallTile(5, tileY), blocksPath: true });
			}
		}
		field.setGoal(85, 45);
		await world.init();
		system.run(50);
		expect(follow(field, 3, 5).y).toBeLessThan(5);

		for(let i = 0; i < 60; i++) {
			world.loadEntity({ x: 45 + i % 3 * 10, y: 45, width: 8, height: 8, velocityX: 0, velocityY: 0 });
		}
		// Not looked at again until the interval is up.
		system.run(50);
		expect(follow(field, 3, 5).y).toBeLessThan(5);
		system.run(50);
		expect(follow(field, 3, 5).y).toBeGreaterThan(5);

		system.crowdSettings.cost = 0;
		system.run(50);
		expect(follow(field, 3, 5).y).toBeLessThan(5);
		system.destroy();
	});

	it('leaves the fields alone while no tile is packed', async () => {
		const world = createNavigationWorld();
		const field = createField();
		const system = new FlowFieldSystem(world, { fields: [field], crowd: { required: ['transform', 'velocity'] }, crowdSettings: { cost: 20, interval: 100 } });
		world.addSystem(system);
		field.setGoal(85, 45);
		await world.init();
		const settle = vi.spyOn(FlowField.prototype, 'settle');
		const runs = (count: number) => {
			settle.mockClear();
			for(let i = 0; i < count; i++) {
				system.run(100);
			}
			return settle.mock.calls.length;
		};
		expect(runs(1)).toBe(1);
		world.loadEntity({ x: 45, y: 45, width: 4, height: 4, velocityX: 0, velocityY: 0 });
		expect(runs(5)).toBe(0);
		for(let i = 0; i < 20; i++) {
			world.loadEntity({ x: 45, y: 45, width: 8, height: 8, velocityX: 0, velocityY: 0 });
		}
		expect(runs(1)).toBe(1);
		settle.mockRestore();
		system.destroy();
	});

	it('takes up new fields on each load', async () => {
		const world = createNavigationWorld();
		let field = createField();
		const system = new FlowFieldSystem(world, { fields: () => [field] });
		world.addSystem(system);
		await world.init();
		field = createField({ tilesWide: 20 });
		field.setGoal(185, 15);
		await Promise.all([world.init(), world.load({ entities: [] })]);
		system.run(50);

		expect(system.fields).toEqual([field]);
		expect(follow(field, 15, 1)).toEqual({ step: FollowStep.Waypoint, x: 16, y: 1 });
		system.destroy();
	});

	it('refuses no fields and fields of different sizes', () => {
		const world = createNavigationWorld();
		expect(() => new FlowFieldSystem(world, { fields: [] })).toThrow('at least one');
		expect(() => new FlowFieldSystem(world, { fields: [createField(), createField({ tilesWide: 5 })] })).toThrow('same size');
	});
});
