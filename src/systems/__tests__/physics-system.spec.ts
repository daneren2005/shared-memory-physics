import { testRandom } from '../../__tests__/fixtures/random';
import PhysicsSystem, { type PhysicsSystemConfig } from '../physics-system';
import { createPhysicsUpdate, type PhysicsWorld } from '../physics-update';
import { POSITION_UPDATED_EVENT } from '../../constants';
import type { BaseEntity } from '@daneren2005/shared-memory-ecs';
import { createTestWorld, type Components, type Config, type TestWorld } from '../../__tests__/fixtures/world';
import { SHAPE_CAPSULE } from '../../components/body-component-constants';
import { collisionUpdate,
	type CollisionUpdateComponents,
	COMMAND_VELOCITY_CATEGORY,
	OTHER_DAMAGE,
	SELF_DAMAGE,
} from '../../__tests__/fixtures/collision-update';

// Worker entry points loaded by @vitest/web-worker for the 'worker' mode below.
const PHYSICS_WORKER_URL = new URL('../../__tests__/fixtures/physics.worker.ts', import.meta.url);
const COLLISION_WORKER_URL = new URL('../../__tests__/fixtures/collision.worker.ts', import.meta.url);

// One second, in the ms elapsedTime uses, so an entity at `velocity` units/s travels `velocity` units per run.
const ONE_SECOND = 1000;

// Waits a macrotask for a worker-mode run to land; a noop wait in main-thread mode.
function flush(): Promise<void> {
	return new Promise(resolve => setTimeout(resolve, 0));
}

// Entity selection and config, which do not depend on the backend, so these stay in-process.
describe('physics-system', () => {
	let world: TestWorld;
	let system: PhysicsSystem<Components>;
	beforeEach(() => {
		world = createTestWorld();
		system = new PhysicsSystem(world);
		world.addSystem(system);
	});
	afterEach(() => {
		system.destroy();
	});

	it('declares the components it writes for conflict scheduling', () => {
		expect(system.writes).toEqual(['transform', 'velocity', 'interpolation']);
		const swept = new PhysicsSystem<Components>(world, { name: 'Swept', updateFunction: createPhysicsUpdate<Components>(), writes: ['transform'] });
		expect(swept.writes).toEqual(['transform', 'velocity', 'interpolation']);
		const colliding = new PhysicsSystem<Components>(world, { name: 'Colliding', updateFunction: createPhysicsUpdate<Components>({ onCollision: () => {} }) });
		expect(colliding.writes).toEqual(['transform', 'velocity', 'interpolation', 'body', 'entity']);
		swept.destroy();
		colliding.destroy();
	});

	it('falls back to the main thread when no worker was supplied', () => {
		expect(system.isWorkerThread).toEqual(false);
	});

	it('commits a run only once it has finished publishing', () => {
		world.loadEntity({ x: 0, y: 0, width: 1, height: 1, velocityX: 1 });
		system.run(50);
		expect(system.committedTick).toBe(system.tick);

		// A worker run stays in flight until its reply lands.
		const running = vi.spyOn(system, 'isCurrentlyRunning').mockReturnValue(true);
		expect(system.committedTick).toBe(system.tick - 1);
		running.mockRestore();
	});

	it('only includes entities with both a transform and a velocity', () => {
		let moving = world.loadEntity({ x: 0, y: 0, width: 1, height: 1, velocityX: 1, velocityY: 1 });
		let noVelocity = world.loadEntity({ x: 0, y: 0, width: 1, height: 1 });
		let noTransform = world.loadEntity({ velocityX: 1, velocityY: 1 });

		expect(Array.from(system.entities.values(), entity => entity.eid)).toEqual([moving.eid]);
		expect(system.isEntityInSystem(noVelocity)).toEqual(false);
		expect(system.isEntityInSystem(noTransform)).toEqual(false);
	});

	it('picks up an entity once a velocity is added to it', () => {
		let entity = world.loadEntity({ x: 0, y: 0, width: 1, height: 1 });
		expect(system.isEntityInSystem(entity)).toEqual(false);

		entity.loadComponent('velocity', { velocityX: 1, velocityY: 1 });
		expect(system.isEntityInSystem(entity)).toEqual(true);

		entity.removeComponent('velocity');
		expect(system.isEntityInSystem(entity)).toEqual(false);
	});

	it('snapshots queued dynamics commands in entity order and consumes the snapshot', () => {
		system.queueForce(10, 1, 2);
		system.queueImpulse(2, 3, 4);
		system.queueVelocity(10, { velocityX: 7 });
		system.queueVelocity(2, { velocityY: -9 });
		const firstWorld: PhysicsWorld = { gameTime: 0, elapsedTime: ONE_SECOND, tick: 0, getString: () => '', random: testRandom() };
		system.addDataToWorld(firstWorld);

		const snapshot = firstWorld.dynamicsCommands;
		expect(snapshot).toBeInstanceOf(Float64Array);
		if(!(snapshot instanceof Float64Array)) {
			throw new Error('Expected a flat dynamics command snapshot');
		}
		expect(Array.from(snapshot)).toEqual([
			2, 0, 0, 3, 4, 2, 0, -9,
			10, 1, 2, 0, 0, 1, 7, 0,
		]);

		const secondWorld: PhysicsWorld = { gameTime: 0, elapsedTime: ONE_SECOND, tick: 0, getString: () => '', random: testRandom() };
		system.addDataToWorld(secondWorld);
		expect(secondWorld.dynamicsCommands).toBeUndefined();
	});
});

// Movement runs against both backends, which must produce identical results: 'main-thread' in-process, 'worker'
// a real worker module.
type Mode = 'main-thread' | 'worker';
const MODES: Array<Mode> = ['main-thread', 'worker'];

describe.each(MODES)('physics-system velocity movement (%s)', (mode) => {
	let world: TestWorld;
	let system: PhysicsSystem<Components>;
	beforeEach(async () => {
		world = createTestWorld();
		system = new PhysicsSystem(world, {
			forceMainThread: mode === 'main-thread',
			getWorker: () => new Worker(PHYSICS_WORKER_URL, { type: 'module' }),
		});
		world.addSystem(system);

		// Wait for the worker to load, so it is never torn down mid-import.
		await system.init();
	});
	afterEach(() => {
		system.destroy();
	});

	// Every entity gets a size, which is what gives it a transform.
	function createEntity(config: Config): BaseEntity<Components, Config> {
		return world.loadEntity({ width: 1, height: 1, ...config });
	}
	async function run(elapsedTime: number): Promise<void> {
		system.run(elapsedTime);
		await flush();
	}

	// Guards the parameterization: a worker silently falling back to the main thread would still pass every test.
	it('uses the backend the mode asked for', () => {
		expect(system.isWorkerThread).toEqual(mode === 'worker');
	});

	it('moves an entity along both axes', async () => {
		let entity = createEntity({ x: 10, y: 20, velocityX: 3, velocityY: -4 });

		await run(ONE_SECOND);

		expect(entity.components.transform?.x).toEqual(13);
		expect(entity.components.transform?.y).toEqual(16);
	});

	it('publishes the final position to the shared spatial map', async () => {
		// Directly constructed test worlds do not call BaseWorld.load, which normally sends the shared heap.
		await system.finishLoading();
		const entity = createEntity({ x: 0, y: 0, velocityX: 100, velocityY: 0 });
		expect(world.searchSpatial(-2, -2, 2, 2).map(found => found.eid)).toEqual([entity.eid]);

		system.run(ONE_SECOND);
		await system.waitForRunToComplete();

		expect(world.searchSpatial(-2, -2, 2, 2).map(found => found.eid)).toEqual([]);
		expect(world.spatialMap.neighbors(100, 0, 1, Infinity)).toEqual([entity.eid]);
		expect(world.spatialMap.search(98, -2, 4, 4)).toEqual([entity.eid]);
		expect(world.searchSpatial(98, -2, 102, 2).map(found => found.eid)).toEqual([entity.eid]);
	});

	it('scales movement by the elapsed time of the run', async () => {
		let entity = createEntity({ x: 0, y: 0, velocityX: 8, velocityY: 4 });

		// A quarter-second run moves a quarter of the per-second velocity.
		await run(ONE_SECOND / 4);

		expect(entity.components.transform?.x).toEqual(2);
		expect(entity.components.transform?.y).toEqual(1);
	});

	it('integrates persistent acceleration on the selected backend', async () => {
		const entity = createEntity({ x: 0, y: 0, velocityX: 0, velocityY: 0, accelerationX: 4, accelerationY: -2 });

		await run(ONE_SECOND / 2);

		expect(entity.components.velocity?.velocityX).toEqual(2);
		expect(entity.components.velocity?.velocityY).toEqual(-1);
		expect(entity.components.transform?.x).toEqual(1);
		expect(entity.components.transform?.y).toEqual(-0.5);
	});

	it('applies a queued force for one run and scales it by mass', async () => {
		const entity = createEntity({ x: 0, y: 0, velocityX: 0, velocityY: 0, mass: 2 });
		system.queueForce(entity, 8, -4);

		await run(ONE_SECOND / 2);

		expect(entity.components.velocity?.velocityX).toEqual(2);
		expect(entity.components.velocity?.velocityY).toEqual(-1);
		expect(entity.components.transform?.x).toEqual(1);
		expect(entity.components.transform?.y).toEqual(-0.5);
	});

	it('applies a queued impulse once and independently of step duration', async () => {
		const entity = createEntity({ x: 0, y: 0, velocityX: 0, velocityY: 0, mass: 2 });
		system.queueImpulse(entity.eid, 8, -4);

		await run(ONE_SECOND / 4);
		expect(entity.components.velocity?.velocityX).toEqual(4);
		expect(entity.components.velocity?.velocityY).toEqual(-2);
		expect(entity.components.transform?.x).toEqual(1);
		expect(entity.components.transform?.y).toEqual(-0.5);

		await run(ONE_SECOND / 4);
		expect(entity.components.velocity?.velocityX).toEqual(4);
		expect(entity.components.velocity?.velocityY).toEqual(-2);
	});

	it('sums force and impulse commands queued for the same run', async () => {
		const entity = createEntity({ x: 0, y: 0, velocityX: 0, velocityY: 0 });
		system.queueForce(entity, 2, 3);
		system.queueForce(entity, 4, 5);
		system.queueImpulse(entity, 6, 7);
		system.queueImpulse(entity, 8, 9);

		await run(ONE_SECOND);

		expect(entity.components.velocity?.velocityX).toEqual(20);
		expect(entity.components.velocity?.velocityY).toEqual(24);
	});

	it('combines persistent acceleration, force, and impulse before movement', async () => {
		const entity = createEntity({
			x: 0,
			y: 0,
			velocityX: 0,
			velocityY: 0,
			accelerationX: 1,
			mass: 2,
		});
		system.queueForce(entity, 2, 0);
		system.queueImpulse(entity, 3, 0);

		await run(ONE_SECOND);

		expect(entity.components.velocity?.velocityX).toEqual(3.5);
		expect(entity.components.transform?.x).toEqual(3.5);
	});

	it('assigns queued velocity axes after other dynamics without changing omitted axes', async () => {
		const entity = createEntity({
			x: 0,
			y: 0,
			velocityX: 1,
			velocityY: 2,
			accelerationX: 1,
			accelerationY: 1,
			mass: 2,
		});
		system.queueForce(entity, 2, 2);
		system.queueImpulse(entity, 2, 2);
		system.queueVelocity(entity, { velocityY: -7 });

		await run(ONE_SECOND);

		expect(entity.components.velocity?.velocityX).toEqual(4);
		expect(entity.components.velocity?.velocityY).toEqual(-7);
		expect(entity.components.transform?.x).toEqual(4);
		expect(entity.components.transform?.y).toEqual(-7);
	});

	it('uses the last queued assignment independently on each velocity axis', async () => {
		const entity = createEntity({ x: 0, y: 0, velocityX: 0, velocityY: 0 });
		system.queueVelocity(entity, { velocityX: 3 });
		system.queueVelocity(entity, { velocityY: 4 });
		system.queueVelocity(entity, { velocityX: 5 });

		await run(ONE_SECOND);

		expect(entity.components.velocity?.velocityX).toEqual(5);
		expect(entity.components.velocity?.velocityY).toEqual(4);
	});

	it('defers a command queued after dispatch until the following run', async () => {
		const entity = createEntity({ x: 0, y: 0, velocityX: 0, velocityY: 0 });

		system.run(ONE_SECOND);
		system.queueImpulse(entity, 4, 0);
		await system.waitForRunToComplete();
		expect(entity.components.velocity?.velocityX).toEqual(0);

		await run(ONE_SECOND);
		expect(entity.components.velocity?.velocityX).toEqual(4);
	});

	it('consumes a command even when its entity is not selected for the run', async () => {
		const entity = createEntity({ x: 0, y: 0 });
		system.queueImpulse(entity, 4, 0);

		await run(ONE_SECOND);
		entity.loadComponent('velocity', { velocityX: 0, velocityY: 0 });
		await run(ONE_SECOND);

		expect(entity.components.velocity?.velocityX).toEqual(0);
	});

	it('rejects non-finite dynamics commands', () => {
		const entity = createEntity({ x: 0, y: 0, velocityX: 0, velocityY: 0 });

		expect(() => system.queueForce(entity, Number.NaN, 0)).toThrow('Force must contain finite numbers');
		expect(() => system.queueImpulse(entity, 0, Number.POSITIVE_INFINITY)).toThrow('Impulse must contain finite numbers');
		expect(() => system.queueVelocity(entity, { velocityY: Number.NEGATIVE_INFINITY }))
			.toThrow('Velocity assignment must contain finite numbers');
	});

	it('accumulates movement across repeated runs', async () => {
		let entity = createEntity({ x: 0, y: 0, velocityX: 5, velocityY: 10 });

		await run(ONE_SECOND);
		await run(ONE_SECOND);
		await run(ONE_SECOND);

		// In worker mode later runs only send the id and rely on the cached block, so a correct total proves that too.
		expect(entity.components.transform?.x).toEqual(15);
		expect(entity.components.transform?.y).toEqual(30);
	});

	it('leaves an entity with zero velocity where it is', async () => {
		let entity = createEntity({ x: 7, y: 9, velocityX: 0, velocityY: 0 });

		await run(ONE_SECOND);

		expect(entity.components.transform?.x).toEqual(7);
		expect(entity.components.transform?.y).toEqual(9);
	});

	it('moves each entity by its own velocity', async () => {
		let fast = createEntity({ x: 0, y: 0, velocityX: 10, velocityY: 0 });
		let slow = createEntity({ x: 0, y: 0, velocityX: 1, velocityY: 0 });
		let still = createEntity({ x: 100, y: 100, tag: 1 });

		await run(ONE_SECOND);

		expect(fast.components.transform?.x).toEqual(10);
		expect(slow.components.transform?.x).toEqual(1);
		// No velocity, so not in the system and never moved.
		expect(still.components.transform?.x).toEqual(100);
		expect(still.components.transform?.y).toEqual(100);
	});

	it('follows a velocity changed after the entity was created', async () => {
		let entity = createEntity({ x: 0, y: 0, velocityX: 1, velocityY: 0 });

		await run(ONE_SECOND);
		expect(entity.components.transform?.x).toEqual(1);

		// The velocity block is shared memory, so a main-thread write is picked up by the next run.
		entity.components.velocity!.velocityX = -2;
		await run(ONE_SECOND);

		expect(entity.components.transform?.x).toEqual(-1);
	});

	it('stops moving an entity once it leaves the system', async () => {
		let entity = createEntity({ x: 0, y: 0, velocityX: 4, velocityY: 0 });

		await run(ONE_SECOND);
		expect(entity.components.transform?.x).toEqual(4);

		entity.removeComponent('velocity');
		await run(ONE_SECOND);

		expect(entity.components.transform?.x).toEqual(4);
	});

	it('moves entities when driven through the world update loop', async () => {
		let entity = createEntity({ x: 0, y: 0, velocityX: 2, velocityY: 3 });

		world.update(ONE_SECOND);
		await flush();

		expect(entity.components.transform?.x).toEqual(2);
		expect(entity.components.transform?.y).toEqual(3);
	});
});

function noop(): void {}

// What a system would tell this run's update about reporting, the only place the answer exists.
function reportsMoves(system: PhysicsSystem<Components, CollisionUpdateComponents>): boolean | undefined {
	const world: PhysicsWorld = { gameTime: 0, elapsedTime: 1000, tick: 0, getString: () => '', random: testRandom() };
	system.addDataToWorld(world);

	return world.reportMoves;
}

// How a collision-detecting system is set up; backend-independent, so in-process.
describe('physics-system collision setup', () => {
	let world: TestWorld;
	let systems: Array<PhysicsSystem<Components, CollisionUpdateComponents>> = [];
	function createSystem(options: PhysicsSystemConfig<Components, CollisionUpdateComponents> = {}) {
		const system = new PhysicsSystem<Components, CollisionUpdateComponents>(world, options);
		systems.push(system);
		world.addSystem(system);

		return system;
	}
	beforeEach(() => {
		world = createTestWorld();
		systems = [];
	});
	afterEach(() => {
		systems.forEach(system => system.destroy());
	});

	it('gathers no collidable query for a system that only moves things', () => {
		expect(createSystem().options.queries).toBeUndefined();
	});

	it('takes the collidable query and extra components from the update function', () => {
		// createPhysicsUpdate stamps both on, so a game declares them once in the shared module.
		const system = createSystem({ updateFunction: collisionUpdate });

		// Collision-owned blocks travel with movers on the collision path - see PhysicsSystem.
		expect(system.options.optional).toEqual(['body', 'bounciness', 'polygon', 'interpolation', 'dynamics', 'entity', 'health']);
		expect(system.options.queries?.collidable).toEqual({
			required: ['transform', 'body'],
			optional: ['velocity', 'entity', 'bounciness', 'health', 'polygon', 'dynamics'],
		});
	});

	it('leaves the body out of a system that only moves things', () => {
		// Nothing reads a category. Interpolation publishes movement; dynamics may change velocity before it.
		expect(createSystem({ optional: ['health'] }).options.optional).toEqual(['interpolation', 'dynamics', 'health']);
	});

	// Reporting moves costs per worker run, so it is decided per run off whether anything is listening.
	describe('reporting moves', () => {
		it('says nothing when nothing is listening', () => {
			expect(reportsMoves(createSystem())).toEqual(false);
		});

		it('starts reporting as soon as something listens', () => {
			const system = createSystem();
			system.on(POSITION_UPDATED_EVENT, noop);

			expect(reportsMoves(system)).toEqual(true);
		});

		it('stops again when the listener goes away', () => {
			// Asked per run, so a scene that tears its listener down stops paying for it.
			const system = createSystem();
			system.on(POSITION_UPDATED_EVENT, noop);
			system.off(POSITION_UPDATED_EVENT, noop);

			expect(reportsMoves(system)).toEqual(false);
		});

		it('can be forced either way', () => {
			// For a listener this system cannot see, and for turning it off regardless.
			expect(reportsMoves(createSystem({ reportMoves: true }))).toEqual(true);

			const silenced = createSystem({ reportMoves: false });
			silenced.on(POSITION_UPDATED_EVENT, noop);
			expect(reportsMoves(silenced)).toEqual(false);
		});
	});

	it('collides with entities the system does not move', () => {
		// The collidable query is everything with a transform, so a velocity-less station is still collidable.
		const system = createSystem({ updateFunction: collisionUpdate });
		const moving = world.loadEntity({ x: 0, y: 0, width: 10, height: 10, velocityX: 1, velocityY: 0, health: 3 });
		const still = world.loadEntity({ x: 100, y: 0, width: 10, height: 10, health: 3 });

		expect(Array.from(system.entities.values(), entity => entity.eid)).toEqual([moving.eid]);
		expect(system.isEntityInSystem(still)).toEqual(false);
		expect(system.options.queries?.collidable).toBeDefined();
	});
});

// Scope bounds a system to one group of the world - a solar system, a level - narrowing the collidable set too,
// so a body outside the group never enters the broadphase and two overlapping groups cannot collide across the
// boundary. Entity selection is backend-independent, so this runs in-process.
describe('physics-system scope', () => {
	const FULL_HEALTH = 10;
	let world: TestWorld;
	let systems: Array<PhysicsSystem<Components, CollisionUpdateComponents>> = [];
	function createScopedSystem(groupId: number, options: PhysicsSystemConfig<Components, CollisionUpdateComponents> = {}) {
		const system = new PhysicsSystem<Components, CollisionUpdateComponents>(world, {
			updateFunction: collisionUpdate,
			scope: entity => entity.components.tag?.tag === groupId,
			...options,
		});
		systems.push(system);
		world.addSystem(system);

		return system;
	}
	beforeEach(() => {
		world = createTestWorld();
		systems = [];
	});
	afterEach(() => {
		systems.forEach(system => system.destroy());
	});

	it('never collides a scoped mover with a body outside its scope, even when their boxes overlap', () => {
		const system = createScopedSystem(1);
		// Same spot, overlapping outright, so nothing but the scope keeps them apart. The station is out of group and
		// has no velocity - it can only ever be the other side of a contact, so it proves the collidable set, not just
		// the movers, is narrowed: were it still in the broadphase the overlap would report a hit.
		const ship = world.loadEntity({ x: 0, y: 0, width: 10, height: 10, velocityX: 0, velocityY: 0, health: FULL_HEALTH, tag: 1 });
		const otherGroup = world.loadEntity({ x: 5, y: 0, width: 10, height: 10, health: FULL_HEALTH, tag: 2 });

		// The out-of-scope body never enters this system at all.
		expect(system.isEntityInSystem(otherGroup)).toEqual(false);

		system.run(ONE_SECOND);

		expect(ship.components.health?.health).toEqual(FULL_HEALTH);
		expect(otherGroup.components.health?.health).toEqual(FULL_HEALTH);
	});

	it('still collides two bodies inside the same scope', () => {
		// The identical overlap as above, but both in group 1: the scope is what changed, so the collision it lets
		// through here is what the cross-group case suppressed - the pair, not the geometry, is the difference.
		const system = createScopedSystem(1);
		const ship = world.loadEntity({ x: 0, y: 0, width: 10, height: 10, velocityX: 0, velocityY: 0, health: FULL_HEALTH, tag: 1 });
		const same = world.loadEntity({ x: 5, y: 0, width: 10, height: 10, health: FULL_HEALTH, tag: 1 });

		system.run(ONE_SECOND);

		expect(ship.components.health?.health).toBeLessThan(FULL_HEALTH);
		expect(same.components.health?.health).toBeLessThan(FULL_HEALTH);
	});

	it('moves only entities that pass both scope and the shard filter', () => {
		// scope bounds the group; the shard filter then takes a subset of it. An entity has to clear both to be moved.
		const system = createScopedSystem(1, { filter: entity => (entity.components.transform?.x ?? 0) >= 0 });
		const inBoth = world.loadEntity({ x: 10, y: 0, width: 1, height: 1, velocityX: 0, velocityY: 0, tag: 1 });
		const wrongGroup = world.loadEntity({ x: 10, y: 0, width: 1, height: 1, velocityX: 0, velocityY: 0, tag: 2 });
		const wrongShard = world.loadEntity({ x: -10, y: 0, width: 1, height: 1, velocityX: 0, velocityY: 0, tag: 1 });

		expect(system.isEntityInSystem(inBoth)).toEqual(true);
		expect(system.isEntityInSystem(wrongGroup)).toEqual(false);
		expect(system.isEntityInSystem(wrongShard)).toEqual(false);
	});
});

// The native bounce driven through the system rather than the update, which is where the blocks a bounce needs
// are decided: bounciness has to reach the collidable query, not only the movers, or nothing ever bounces.
describe('physics-system native bounce', () => {
	const sweepUpdate = createPhysicsUpdate<Components>();
	let world: TestWorld;
	let system: PhysicsSystem<Components>;
	beforeEach(() => {
		world = createTestWorld();
		system = new PhysicsSystem(world, { updateFunction: sweepUpdate });
		world.addSystem(system);
	});
	afterEach(() => {
		system.destroy();
	});

	// Enough 50ms steps to cover the gap in each case and leave the bounce behind.
	function runUntilContact(): void {
		for(let i = 0; i < 20; i++) {
			system.run(50);
		}
	}

	it('turns a bouncy entity around off a wall it has no callback for', () => {
		const ball = world.loadEntity({ x: 100, y: 400, radius: 12, velocityX: -160, bounciness: 1 });
		world.loadEntity({ x: -200, y: 400, width: 400, height: 1600 });

		runUntilContact();

		expect(ball.components.velocity?.velocityX).toBeCloseTo(160, 3);
	});

	it('turns both sides of a contact around', () => {
		const first = world.loadEntity({ x: 0, y: 0, radius: 5, velocityX: 20, bounciness: 1 });
		const second = world.loadEntity({ x: 30, y: 0, radius: 5, velocityX: -20, bounciness: 1 });

		runUntilContact();

		expect(first.components.velocity?.velocityX).toBeCloseTo(-20, 3);
		expect(second.components.velocity?.velocityX).toBeCloseTo(20, 3);
	});
});

// Collisions run against both backends: the callback must behave identically in-process or in a real worker.
describe.each(MODES)('physics-system collisions (%s)', (mode) => {
	let world: TestWorld;
	let system: PhysicsSystem<Components, CollisionUpdateComponents>;
	beforeEach(async () => {
		world = createTestWorld();
		system = new PhysicsSystem<Components, CollisionUpdateComponents>(world, {
			updateFunction: collisionUpdate,
			forceMainThread: mode === 'main-thread',
			getWorker: () => new Worker(COLLISION_WORKER_URL, { type: 'module' }),
		});
		world.addSystem(system);

		await system.init();
	});
	afterEach(() => {
		system.destroy();
	});

	// A 10x10 mover that can be hurt, with health high enough not to die by accident.
	const FULL_HEALTH = 10;
	function createShip(config: Config): BaseEntity<Components, Config> {
		return world.loadEntity({ width: 10, height: 10, velocityX: 0, velocityY: 0, health: FULL_HEALTH, ...config });
	}
	// No velocity, so never moved and only ever the `other` side of a collision.
	function createStation(config: Config): BaseEntity<Components, Config> {
		return world.loadEntity({ width: 10, height: 10, health: FULL_HEALTH, ...config });
	}
	async function run(elapsedTime: number): Promise<void> {
		system.run(elapsedTime);
		await flush();
	}

	it('runs the callback for an entity that has moved onto another', async () => {
		let first = createShip({ x: 0, y: 0 });
		let second = createShip({ x: 5, y: 0 });

		await run(ONE_SECOND);

		// One call for the pair, whichever side reached the contact first: it takes the self damage, the other side
		// the other damage. The pair is not reported again from the second entity's turn.
		expect(first.components.health?.health).toEqual(FULL_HEALTH - SELF_DAMAGE);
		expect(second.components.health?.health).toEqual(FULL_HEALTH - OTHER_DAMAGE);
	});

	it('leaves entities that are not touching alone', async () => {
		let first = createShip({ x: 0, y: 0 });
		let second = createShip({ x: 100, y: 0 });

		await run(ONE_SECOND);

		expect(first.components.health?.health).toEqual(FULL_HEALTH);
		expect(second.components.health?.health).toEqual(FULL_HEALTH);
	});

	it('collides an entity with one that has no velocity of its own', async () => {
		let ship = createShip({ x: 0, y: 0 });
		let station = createStation({ x: 5, y: 0 });

		await run(ONE_SECOND);

		// Only the ship moved, so only its callback ran: self damage, and other damage into the station's block.
		expect(ship.components.health?.health).toEqual(FULL_HEALTH - SELF_DAMAGE);
		expect(station.components.health?.health).toEqual(FULL_HEALTH - OTHER_DAMAGE);
	});

	it('ignores an entity the game never gave a size', async () => {
		let sized = createShip({ x: 0, y: 0 });
		let unsized = createShip({ x: 0, y: 0, width: 0, height: 0 });

		await run(ONE_SECOND);

		expect(sized.components.health?.health).toEqual(FULL_HEALTH);
		expect(unsized.components.health?.health).toEqual(FULL_HEALTH);
	});

	// Sizes via radius, so it cannot go through createShip, whose width/height defaults would be refused.
	function createRound(config: Config): BaseEntity<Components, Config> {
		return world.loadEntity({ velocityX: 0, velocityY: 0, health: FULL_HEALTH, ...config });
	}

	it('collides two circles, and rounds off the corner a box would keep', async () => {
		// Offset further than two circles reach, though two boxes still would.
		let first = createRound({ x: 0, y: 0, radius: 5 });
		let second = createRound({ x: 8, y: 8, radius: 5 });

		await run(ONE_SECOND);

		expect(first.components.health?.health).toEqual(FULL_HEALTH);
		expect(second.components.health?.health).toEqual(FULL_HEALTH);

		// The same positions as boxes do collide, so the shape is doing the work, not the distance.
		let box = createShip({ x: 100, y: 100 });
		let other = createShip({ x: 108, y: 108 });
		await run(ONE_SECOND);

		expect(box.components.health?.health).toBeLessThan(FULL_HEALTH);
		expect(other.components.health?.health).toBeLessThan(FULL_HEALTH);
	});

	it('carries polygon vertices through the collision worker query', async () => {
		const polygon = world.loadEntity({
			x: 0,
			y: 0,
			vertices: [[-5, -5], [5, 0], [-5, 5]],
			health: FULL_HEALTH,
		});
		const ship = createShip({ x: 2, y: 0 });

		await run(ONE_SECOND);

		expect(ship.components.health?.health).toEqual(FULL_HEALTH - SELF_DAMAGE);
		expect(polygon.components.health?.health).toEqual(FULL_HEALTH - OTHER_DAMAGE);
	});

	it('collides a capsule along its length', async () => {
		// 40 long, so its cap reaches x = 20 and just catches a ship whose edge is at 15.5.
		let capsule = createShip({ x: 0, y: 0, width: 40, height: 10, shape: SHAPE_CAPSULE });
		let target = createShip({ x: 20.5, y: 0 });

		await run(ONE_SECOND);

		expect(capsule.components.health?.health).toBeLessThan(FULL_HEALTH);
		expect(target.components.health?.health).toBeLessThan(FULL_HEALTH);
	});

	it('does not collide a capsule with what is off its ends', async () => {
		let capsule = createShip({ x: 0, y: 0, width: 40, height: 10, shape: SHAPE_CAPSULE });
		// Beyond the cap by more than the ship's half width.
		let target = createShip({ x: 40, y: 0 });

		await run(ONE_SECOND);

		expect(capsule.components.health?.health).toEqual(FULL_HEALTH);
		expect(target.components.health?.health).toEqual(FULL_HEALTH);
	});

	it('collides a circle with a capsule it has moved onto', async () => {
		let capsule = createShip({ x: 0, y: 0, width: 40, height: 10, shape: SHAPE_CAPSULE });
		// Dropping onto the capsule's side from 20 up at 15/s.
		let circle = createRound({ x: 0, y: 20, radius: 1, velocityY: -15 });

		await run(ONE_SECOND);

		// Stopped on the surface, not the whole 15: 5 of thickness plus its own 1 of radius is as close as it gets.
		expect(circle.components.transform?.y).toBeCloseTo(6);
		expect(circle.components.health?.health).toBeLessThan(FULL_HEALTH);
		expect(capsule.components.health?.health).toBeLessThan(FULL_HEALTH);
	});

	// Categories are the game's to name; the library only ever reads them as bits.
	const GROUND = 1 << 0;
	const AIR = 1 << 1;
	const PROJECTILE = 1 << 2;
	const groundUnit = { collideCategory: GROUND, collideMask: GROUND | PROJECTILE };
	const airUnit = { collideCategory: AIR, collideMask: AIR | PROJECTILE };
	const rangedAttack = { collideCategory: PROJECTILE, collideMask: GROUND | AIR };

	it('does not collide entities their categories keep apart', async () => {
		// Right on top of each other, so only the categories keep them apart.
		let ground = createShip({ x: 0, y: 0, ...groundUnit });
		let air = createShip({ x: 5, y: 0, ...airUnit });

		await run(ONE_SECOND);

		expect(ground.components.health?.health).toEqual(FULL_HEALTH);
		expect(air.components.health?.health).toEqual(FULL_HEALTH);
	});

	it('collides a ranged attack with both a ground and an air unit', async () => {
		let attack = createShip({ x: 0, y: 0, ...rangedAttack });
		let ground = createShip({ x: 5, y: 0, ...groundUnit });
		let air = createShip({ x: 0, y: 5, ...airUnit });

		await run(ONE_SECOND);

		// Two contacts, one call each, both claimed by the attack: it takes the self damage twice and deals the
		// other damage to each of the two it landed on.
		expect(attack.components.health?.health).toEqual(FULL_HEALTH - SELF_DAMAGE * 2);
		expect(ground.components.health?.health).toEqual(FULL_HEALTH - OTHER_DAMAGE);
		expect(air.components.health?.health).toEqual(FULL_HEALTH - OTHER_DAMAGE);
	});

	it('leaves an entity with a category of 0 out of collisions entirely', async () => {
		let ship = createShip({ x: 0, y: 0 });
		let ghost = createShip({ x: 5, y: 0, collideCategory: 0 });

		await run(ONE_SECOND);

		expect(ship.components.health?.health).toEqual(FULL_HEALTH);
		expect(ghost.components.health?.health).toEqual(FULL_HEALTH);
	});

	it('follows a category changed after the entity was created', async () => {
		// The body block is shared memory, so a unit that takes off is picked up by the next run.
		let ground = createShip({ x: 0, y: 0, ...groundUnit });
		let air = createShip({ x: 5, y: 0, ...airUnit });

		await run(ONE_SECOND);
		expect(ground.components.health?.health).toEqual(FULL_HEALTH);

		ground.components.body!.collideCategory = AIR;
		ground.components.body!.collideMask = AIR | PROJECTILE;
		await run(ONE_SECOND);

		expect(ground.components.health?.health).toEqual(FULL_HEALTH - SELF_DAMAGE);
		expect(air.components.health?.health).toEqual(FULL_HEALTH - OTHER_DAMAGE);
	});

	it('takes the entity\'s rotation into account', async () => {
		let first = createShip({ x: 0, y: 0, width: 2, height: 10 });
		let second = createShip({ x: 5, y: 0, width: 2, height: 10 });

		await run(ONE_SECOND);
		expect(first.components.health?.health).toEqual(FULL_HEALTH);

		// Laid on its side, the second bar's long edge crosses the gap.
		second.components.transform!.angle = Math.PI / 2;
		await run(ONE_SECOND);

		expect(first.components.health?.health).toEqual(FULL_HEALTH - SELF_DAMAGE);
		expect(second.components.health?.health).toEqual(FULL_HEALTH - OTHER_DAMAGE);
	});

	it('collides an entity in the same run its movement drove it in', async () => {
		// 20 apart, 10 wide each, closing at 6/s from both sides: they meet part way through this run.
		let first = createShip({ x: 0, y: 0, velocityX: 6 });
		let second = createShip({ x: 20, y: 0, velocityX: -6 });

		await run(ONE_SECOND);

		// Checked straight after each move, so this run reports it: the first gets its whole 6, the second stops
		// on its edge 4 into its own 6.
		expect(first.components.transform?.x).toEqual(6);
		expect(second.components.transform?.x).toBeCloseTo(16);
		expect(first.components.health?.health).toBeLessThan(FULL_HEALTH);
		expect(second.components.health?.health).toBeLessThan(FULL_HEALTH);
	});

	it('finds a pair the broadphase would lose without room for their velocity', async () => {
		// 80 apart, closing at 40/s: only the velocity room keeps the pair in the running.
		let first = createShip({ x: 0, y: 0, velocityX: 40 });
		let second = createShip({ x: 80, y: 0, velocityX: -40 });

		await run(ONE_SECOND);

		// The first has 30 of clear road when it moves, so takes its whole 40; the second runs into it there.
		expect(first.components.transform?.x).toEqual(40);
		expect(second.components.transform?.x).toBeCloseTo(50);
		expect(first.components.health?.health).toBeLessThan(FULL_HEALTH);
		expect(second.components.health?.health).toBeLessThan(FULL_HEALTH);
	});

	it('grows the broadphase for velocity acceleration will add this run', async () => {
		const first = createShip({ x: 0, y: 0, velocityX: 0, accelerationX: 40 });
		const second = createShip({ x: 80, y: 0, velocityX: 0, accelerationX: -40 });

		await run(ONE_SECOND);

		expect(first.components.transform?.x).toEqual(40);
		expect(second.components.transform?.x).toBeCloseTo(50);
		expect(first.components.health?.health).toBeLessThan(FULL_HEALTH);
		expect(second.components.health?.health).toBeLessThan(FULL_HEALTH);
	});

	it('grows the broadphase for velocity queued impulses will add this run', async () => {
		const first = createShip({ x: 0, y: 0, velocityX: 0, mass: 2 });
		const second = createShip({ x: 80, y: 0, velocityX: 0, mass: 2 });
		system.queueImpulse(first, 80, 0);
		system.queueImpulse(second, -80, 0);

		await run(ONE_SECOND);

		expect(first.components.transform?.x).toEqual(40);
		expect(second.components.transform?.x).toBeCloseTo(50);
		expect(first.components.health?.health).toBeLessThan(FULL_HEALTH);
		expect(second.components.health?.health).toBeLessThan(FULL_HEALTH);
	});

	it('grows the broadphase for velocity assignments queued for this run', async () => {
		const first = createShip({ x: 0, y: 0, velocityX: 0 });
		const second = createShip({ x: 80, y: 0, velocityX: 0 });
		system.queueVelocity(first, { velocityX: 40 });
		system.queueVelocity(second, { velocityX: -40 });

		await run(ONE_SECOND);

		expect(first.components.transform?.x).toEqual(40);
		expect(second.components.transform?.x).toBeCloseTo(50);
		expect(first.components.health?.health).toBeLessThan(FULL_HEALTH);
		expect(second.components.health?.health).toBeLessThan(FULL_HEALTH);
	});

	it('stops an entity on the edge of what it moves into rather than inside it', async () => {
		// 30 apart, 10 wide each, so edges meet at 20 - short of the 25 asked for.
		let ship = createShip({ x: 0, y: 0, velocityX: 25 });
		let station = createStation({ x: 30, y: 0 });

		await run(ONE_SECOND);

		expect(ship.components.transform?.x).toBeCloseTo(20, 3);
		// The callback still ran, even though the two are only touching.
		expect(ship.components.health?.health).toEqual(FULL_HEALTH - SELF_DAMAGE);
		expect(station.components.health?.health).toEqual(FULL_HEALTH - OTHER_DAMAGE);
	});

	it('applies a callback command without requiring a separate load phase', async () => {
		const ship = createShip({ x: 0, y: 0, velocityX: 25, collideCategory: COMMAND_VELOCITY_CATEGORY });
		createStation({ x: 30, y: 0 });

		await run(ONE_SECOND);
		expect(ship.components.transform?.x).toBeCloseTo(20, 3);
		expect(ship.components.body?.collideCategory).toEqual(COMMAND_VELOCITY_CATEGORY);
		expect(ship.components.health?.health).toBeLessThan(FULL_HEALTH);

		await run(ONE_SECOND);
		expect(ship.components.velocity?.velocityX).toEqual(-12);
		expect(ship.components.transform?.x).toBeCloseTo(8, 3);
	});

	it('does not stop inside the near entity because the far one collided first', async () => {
		// The far station is ahead of the near one in the query, so stopping at the first collision would rest at
		// 18, inside the near one.
		let far = createStation({ x: 28, y: 0 });
		let near = createStation({ x: 20, y: 0 });
		let ship = createShip({ x: 0, y: 0, velocityX: 25 });

		await run(ONE_SECOND);

		expect(ship.components.transform?.x).toBeCloseTo(10, 3);
		// Only the near one was reached.
		expect(near.components.health?.health).toEqual(FULL_HEALTH - OTHER_DAMAGE);
		expect(far.components.health?.health).toEqual(FULL_HEALTH);
		expect(ship.components.health?.health).toEqual(FULL_HEALTH - SELF_DAMAGE);
	});

	it('holds an entity against what it is up against run after run', async () => {
		// Closes the last 4 of the gap on the first run, touching at 20.
		let ship = createShip({ x: 16, y: 0, velocityX: 5 });
		createStation({ x: 30, y: 0 });

		await run(ONE_SECOND);
		const restingPlace = ship.components.transform?.x;
		expect(restingPlace).toBeCloseTo(20, 3);

		// Still pushing with nowhere to go: the position does not creep, and the collision keeps being reported.
		await run(ONE_SECOND);

		expect(ship.components.transform?.x).toEqual(restingPlace);
		expect(ship.components.health?.health).toEqual(FULL_HEALTH - SELF_DAMAGE * 2);
	});

	it('reports the entities that moved on the system, once for the run', async () => {
		let ship = createShip({ x: 0, y: 0, velocityX: 3, velocityY: -4 });
		let reported: Array<Array<number>> = [];
		system.on(POSITION_UPDATED_EVENT, (entityIds: Array<number>) => {
			reported.push(entityIds);
		});

		await run(ONE_SECOND);

		// One call for the run carrying the ids, not an event apiece.
		expect(reported).toEqual([[ship.eid]]);
		// No position came with the id: the transform is shared memory, readable off the entity when the event lands.
		expect(ship.components.transform?.x).toBeCloseTo(3, 3);
		expect(ship.components.transform?.y).toBeCloseTo(-4, 3);
	});

	it('does not report the move as component property changes as well', async () => {
		let ship = createShip({ x: 0, y: 0, velocityX: 3, velocityY: -4 });
		let reported: Array<string> = [];
		ship.on('component-property-updated', (componentName: string, prop: string) => {
			reported.push(`${componentName}.${prop}`);
		});

		await run(ONE_SECOND);

		expect(reported).toEqual([]);
	});

	it('reports the position it came to rest at, not the one it was heading for', async () => {
		let ship = createShip({ x: 0, y: 0, velocityX: 25 });
		createStation({ x: 30, y: 0 });
		// Where the ship stood each time its move was reported, read off the block like a listener does.
		let reported: Array<number> = [];
		system.on(POSITION_UPDATED_EVENT, (entityIds: Array<number>) => {
			expect(entityIds).toEqual([ship.eid]);
			reported.push(ship.components.transform!.x);
		});

		await run(ONE_SECOND);

		// One report: the block is only written once the sweep has settled where the entity may go.
		expect(reported).toHaveLength(1);
		expect(reported[0]).toBeCloseTo(20, 3);
	});

	it('keeps moving entities while it collides them', async () => {
		let first = createShip({ x: 0, y: 0, velocityX: 3 });
		let second = createShip({ x: 5, y: 0, velocityX: 3 });

		await run(ONE_SECOND);

		expect(first.components.transform?.x).toEqual(3);
		expect(second.components.transform?.x).toEqual(8);
		expect(first.components.health?.health).toBeLessThan(FULL_HEALTH);
	});

	it('reports a death the callback triggered back to the main thread', async () => {
		let ship = createShip({ x: 0, y: 0, health: SELF_DAMAGE });
		let station = createStation({ x: 5, y: 0 });
		let died: Array<number> = [];
		ship.on('death', () => died.push(ship.eid));
		station.on('death', () => died.push(station.eid));

		await run(ONE_SECOND);

		// The callback runs with only blocks in reach, so a death gets back to the main thread as an event.
		expect(died).toEqual([ship.eid]);
		expect(ship.components.health?.health).toEqual(0);
	});

	it('stops colliding an entity once it leaves the world', async () => {
		let ship = createShip({ x: 0, y: 0 });
		let station = createStation({ x: 5, y: 0 });

		await run(ONE_SECOND);
		expect(ship.components.health?.health).toEqual(FULL_HEALTH - SELF_DAMAGE);

		world.removeEntity(station);
		await run(ONE_SECOND);

		expect(ship.components.health?.health).toEqual(FULL_HEALTH - SELF_DAMAGE);
	});
});
