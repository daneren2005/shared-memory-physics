import { testRandom } from '../../__tests__/fixtures/random';
import { physicsUpdate, createPhysicsUpdate, type PhysicsWorld } from '../physics-update';
import { COLLIDABLE_QUERY, POSITION_UPDATED_EVENT } from '../../constants';
import { DEAD_INDEX } from '@daneren2005/shared-memory-ecs';
import type { EntityWorkerSystemCallbacks } from '@daneren2005/shared-memory-ecs';
import { loadFloat32, storeFloat32 } from '@daneren2005/shared-memory-objects/utils/float32-atomics';
import type { PhysicsComponents, PhysicsUpdateComponents } from '../../components/registry';
import type { MovingEntity } from '../collision';
import {
	isDying,
} from '../../components/body-component';
import {
	BODY_CATEGORY_INDEX,
	BODY_CCD_FLAG,
	BODY_FLAGS_INDEX,
	BODY_MASK_INDEX,
	BODY_SENSOR_FLAG,
	BODY_SIZE,
	DEFAULT_COLLIDE_CATEGORY,
	DEFAULT_COLLIDE_MASK,
	SHAPE_CIRCLE,
	SHAPE_RECTANGLE,
} from '../../components/body-component-constants';
import { BOUNCINESS_INDEX, BOUNCINESS_SIZE } from '../../components/bounciness-component-constants';
import { TRANSFORM_HEIGHT_INDEX, TRANSFORM_SIZE, TRANSFORM_WIDTH_INDEX, TRANSFORM_X_INDEX, TRANSFORM_Y_INDEX } from '../../components/transform-component-constants';
import { VELOCITY_DAMPING_INDEX, VELOCITY_SIZE, VELOCITY_X_INDEX, VELOCITY_Y_INDEX } from '../../components/velocity-component-constants';
import {
	DYNAMICS_ACCELERATION_X_INDEX,
	DYNAMICS_ACCELERATION_Y_INDEX,
	DYNAMICS_INVERSE_MASS_INDEX,
	DYNAMICS_SIZE,
} from '../../components/dynamics-component-constants';
import {
	INTERPOLATION_CHANNEL_INDEX,
	INTERPOLATION_DURATION_INDEX,
	INTERPOLATION_PREVIOUS_DURATION_INDEX,
	INTERPOLATION_PREVIOUS_TICK_INDEX,
	INTERPOLATION_PREVIOUS_TOTAL_DURATION_INDEX,
	INTERPOLATION_PREVIOUS_X_INDEX,
	INTERPOLATION_PREVIOUS_Y_INDEX,
	INTERPOLATION_SIZE,
	INTERPOLATION_TICK_INDEX,
	INTERPOLATION_TOTAL_DURATION_INDEX,
} from '../../components/interpolation-component-constants';

// Drives the update against raw blocks with no world or system, pinning down the integration math itself;
// physics-system.spec.ts covers the same end to end.
describe('physics-update', () => {
	const callbacks: EntityWorkerSystemCallbacks = {
		entityComponentChanged: () => {},
		emitEntityEvent: () => {},
		emitSystemEvent: () => {},
		entityDied: () => {},
		addComponent: () => {},
		removeComponent: () => {},
		createEntity: () => {},
	};

	function move(position: [number, number], velocity: [number, number], elapsedTime: number): [number, number] {
		// Full block size, written through the exported offsets, so a transform that grows fields does not change
		// what this tests.
		const transform = new Float32Array(TRANSFORM_SIZE);
		transform[TRANSFORM_X_INDEX] = position[0];
		transform[TRANSFORM_Y_INDEX] = position[1];

		const velocityBlock = new Float32Array(VELOCITY_SIZE);
		velocityBlock[VELOCITY_X_INDEX] = velocity[0];
		velocityBlock[VELOCITY_Y_INDEX] = velocity[1];

		const world: PhysicsWorld = { gameTime: 0, elapsedTime, tick: 1, getString: () => '', random: testRandom() };
		physicsUpdate(world, 1, { transform, velocity: velocityBlock }, {}, callbacks);

		return [transform[TRANSFORM_X_INDEX], transform[TRANSFORM_Y_INDEX]];
	}

	function acceleratedMove(
		position: [number, number],
		velocity: [number, number],
		acceleration: [number, number],
		elapsedTime: number,
	): { position: [number, number], velocity: [number, number] } {
		const transform = new Float32Array(TRANSFORM_SIZE);
		transform[TRANSFORM_X_INDEX] = position[0];
		transform[TRANSFORM_Y_INDEX] = position[1];
		const velocityBlock = new Float32Array(VELOCITY_SIZE);
		velocityBlock[VELOCITY_X_INDEX] = velocity[0];
		velocityBlock[VELOCITY_Y_INDEX] = velocity[1];
		const dynamics = new Float32Array(DYNAMICS_SIZE);
		dynamics[DYNAMICS_ACCELERATION_X_INDEX] = acceleration[0];
		dynamics[DYNAMICS_ACCELERATION_Y_INDEX] = acceleration[1];
		dynamics[DYNAMICS_INVERSE_MASS_INDEX] = 1;

		physicsUpdate(
			{ gameTime: 0, elapsedTime, tick: 1, getString: () => '', random: testRandom() },
			1,
			{ transform, velocity: velocityBlock, dynamics },
			{},
			callbacks,
		);

		return {
			position: [transform[TRANSFORM_X_INDEX], transform[TRANSFORM_Y_INDEX]],
			velocity: [velocityBlock[VELOCITY_X_INDEX], velocityBlock[VELOCITY_Y_INDEX]],
		};
	}

	function commandedMove(
		mass: number | undefined,
		elapsedTime: number,
		force: [number, number],
		impulse: [number, number],
	): { position: [number, number], velocity: [number, number] } {
		const transform = new Float32Array(TRANSFORM_SIZE);
		const velocity = new Float32Array(VELOCITY_SIZE);
		let dynamics: Float32Array | undefined;
		if(mass !== undefined) {
			dynamics = new Float32Array(DYNAMICS_SIZE);
			dynamics[DYNAMICS_INVERSE_MASS_INDEX] = 1 / mass;
		}
		const world: PhysicsWorld = {
			gameTime: 0,
			elapsedTime,
			tick: 1,
			getString: () => '', random: testRandom(),
			dynamicsCommands: [{ entityId: 1, forceX: force[0], forceY: force[1], impulseX: impulse[0], impulseY: impulse[1] }],
		};

		physicsUpdate(world, 1, { transform, velocity, dynamics }, {}, callbacks);

		return {
			position: [transform[TRANSFORM_X_INDEX], transform[TRANSFORM_Y_INDEX]],
			velocity: [velocity[VELOCITY_X_INDEX], velocity[VELOCITY_Y_INDEX]],
		};
	}

	function dampedMove(
		velocity: [number, number],
		damping: number,
		elapsedTime: number,
		acceleration?: [number, number],
	): { position: [number, number], velocity: [number, number] } {
		const transform = new Float32Array(TRANSFORM_SIZE);
		const velocityBlock = new Float32Array(VELOCITY_SIZE);
		velocityBlock[VELOCITY_X_INDEX] = velocity[0];
		velocityBlock[VELOCITY_Y_INDEX] = velocity[1];
		velocityBlock[VELOCITY_DAMPING_INDEX] = damping;
		let dynamics: Float32Array | undefined;
		if(acceleration) {
			dynamics = new Float32Array(DYNAMICS_SIZE);
			dynamics[DYNAMICS_ACCELERATION_X_INDEX] = acceleration[0];
			dynamics[DYNAMICS_ACCELERATION_Y_INDEX] = acceleration[1];
			dynamics[DYNAMICS_INVERSE_MASS_INDEX] = 1;
		}

		physicsUpdate({ gameTime: 0, elapsedTime, tick: 1, getString: () => '', random: testRandom() }, 1, { transform, velocity: velocityBlock, dynamics }, {}, callbacks);

		return {
			position: [transform[TRANSFORM_X_INDEX], transform[TRANSFORM_Y_INDEX]],
			velocity: [velocityBlock[VELOCITY_X_INDEX], velocityBlock[VELOCITY_Y_INDEX]],
		};
	}

	it('adds one second of velocity to the position', () => {
		expect(move([0, 0], [3, 4], 1000)).toEqual([3, 4]);
	});

	it('scales velocity by the elapsed time', () => {
		expect(move([0, 0], [10, 20], 500)).toEqual([5, 10]);
	});

	it('moves relative to the current position', () => {
		expect(move([100, -50], [1, 2], 1000)).toEqual([101, -48]);
	});

	it('moves backwards on a negative velocity', () => {
		expect(move([0, 0], [-2, -6], 1000)).toEqual([-2, -6]);
	});

	it('does not move on a zero velocity', () => {
		expect(move([12, 34], [0, 0], 1000)).toEqual([12, 34]);
	});

	it('does not move on a zero elapsed time', () => {
		expect(move([12, 34], [5, 5], 0)).toEqual([12, 34]);
	});

	it('keeps each axis independent', () => {
		expect(move([0, 0], [5, 0], 1000)).toEqual([5, 0]);
		expect(move([0, 0], [0, 5], 1000)).toEqual([0, 5]);
	});

	it('marks interpolation dirty before changing a published segment', () => {
		const transform = new Float32Array(TRANSFORM_SIZE);
		const velocity = new Float32Array(VELOCITY_SIZE);
		velocity[VELOCITY_X_INDEX] = 10;
		const interpolationBlock = new Float32Array(new SharedArrayBuffer(INTERPOLATION_SIZE * Float32Array.BYTES_PER_ELEMENT));
		let dirtyBeforeSegmentWrite = false;
		const interpolation = new Proxy(interpolationBlock, {
			get(target, property) {
				return Reflect.get(target, property, target);
			},
			set(target, property, value) {
				if(property === String(INTERPOLATION_DURATION_INDEX)) {
					dirtyBeforeSegmentWrite = Number.isNaN(loadFloat32(target, INTERPOLATION_TICK_INDEX));
				}

				return Reflect.set(target, property, value, target);
			},
		});

		physicsUpdate(
			{ gameTime: 0, elapsedTime: 50, tick: 2, getString: () => '', random: testRandom() },
			1,
			{ transform, velocity, interpolation },
			{},
			callbacks,
		);

		expect(dirtyBeforeSegmentWrite).toBe(true);
		expect(loadFloat32(interpolationBlock, INTERPOLATION_TICK_INDEX)).toBe(2);
	});

	it('keeps the publication it replaces complete in the previous slot before invalidating it', () => {
		const transform = new Float32Array(TRANSFORM_SIZE);
		transform[TRANSFORM_X_INDEX] = 5;
		transform[TRANSFORM_Y_INDEX] = 7;
		const velocity = new Float32Array(VELOCITY_SIZE);
		velocity[VELOCITY_X_INDEX] = 10;
		const interpolationBlock = new Float32Array(new SharedArrayBuffer(INTERPOLATION_SIZE * Float32Array.BYTES_PER_ELEMENT));
		interpolationBlock[INTERPOLATION_DURATION_INDEX] = 40;
		interpolationBlock[INTERPOLATION_TOTAL_DURATION_INDEX] = 90;
		storeFloat32(interpolationBlock, INTERPOLATION_TICK_INDEX, 1);
		let previousTickAtSegmentWrite = Number.NaN;
		const interpolation = new Proxy(interpolationBlock, {
			get(target, property) {
				return Reflect.get(target, property, target);
			},
			set(target, property, value) {
				if(property === String(INTERPOLATION_DURATION_INDEX)) {
					previousTickAtSegmentWrite = loadFloat32(target, INTERPOLATION_PREVIOUS_TICK_INDEX);
				}

				return Reflect.set(target, property, value, target);
			},
		});

		physicsUpdate(
			{ gameTime: 0, elapsedTime: 50, tick: 2, interpolationChannel: 3, getString: () => '', random: testRandom() },
			1,
			{ transform, velocity, interpolation },
			{},
			callbacks,
		);

		expect(previousTickAtSegmentWrite).toBe(1);
		expect(interpolationBlock[INTERPOLATION_PREVIOUS_X_INDEX]).toBe(5);
		expect(interpolationBlock[INTERPOLATION_PREVIOUS_Y_INDEX]).toBe(7);
		expect(interpolationBlock[INTERPOLATION_PREVIOUS_DURATION_INDEX]).toBe(40);
		expect(interpolationBlock[INTERPOLATION_PREVIOUS_TOTAL_DURATION_INDEX]).toBe(90);
		expect(interpolationBlock[INTERPOLATION_CHANNEL_INDEX]).toBe(3);
		expect(interpolationBlock[INTERPOLATION_TOTAL_DURATION_INDEX]).toBe(140);
		expect(loadFloat32(interpolationBlock, INTERPOLATION_TICK_INDEX)).toBe(2);
	});

	it('integrates acceleration into velocity before moving', () => {
		const result = acceleratedMove([0, 0], [2, -1], [3, 5], 1000);

		expect(result.velocity).toEqual([5, 4]);
		expect(result.position).toEqual([5, 4]);
	});

	it('scales acceleration by elapsed time with semi-implicit movement', () => {
		const result = acceleratedMove([10, 20], [2, 4], [6, -2], 500);

		expect(result.velocity).toEqual([5, 3]);
		expect(result.position).toEqual([12.5, 21.5]);
	});

	it('does not integrate acceleration over zero elapsed time', () => {
		const result = acceleratedMove([10, 20], [2, 4], [6, -2], 0);

		expect(result.velocity).toEqual([2, 4]);
		expect(result.position).toEqual([10, 20]);
	});

	it('integrates a force for the duration of the step and scales it by mass', () => {
		const result = commandedMove(2, 500, [8, -4], [0, 0]);

		expect(result.velocity).toEqual([2, -1]);
		expect(result.position).toEqual([1, -0.5]);
	});

	it('applies an impulse independently of step duration and scales it by mass', () => {
		const result = commandedMove(2, 250, [0, 0], [8, -4]);
		const longerStep = commandedMove(2, 1000, [0, 0], [8, -4]);

		expect(result.velocity).toEqual([4, -2]);
		expect(result.position).toEqual([1, -0.5]);
		expect(longerStep.velocity).toEqual(result.velocity);
	});

	it('treats an entity without dynamics as mass one for commands', () => {
		const result = commandedMove(undefined, 1000, [3, 4], [5, 6]);

		expect(result.velocity).toEqual([8, 10]);
		expect(result.position).toEqual([8, 10]);
	});

	it('bleeds velocity off with linear damping so a mover coasts to a stop', () => {
		// 1/(1+damping*dt): damping 1 over a full second halves the speed, and never reverses it.
		const result = dampedMove([10, -20], 1, 1000);

		expect(result.velocity).toEqual([5, -10]);
		expect(result.position).toEqual([5, -10]);
	});

	it('keeps damping stable across step sizes', () => {
		// Ten 100ms steps of damping 1 stay a decaying positive value, never overshooting past zero.
		let speed = 100;
		for(let step = 0; step < 10; step++) {
			speed = dampedMove([speed, 0], 1, 100).velocity[0];
		}

		expect(speed).toBeGreaterThan(0);
		expect(speed).toBeLessThan(100);
	});

	it('damps the integrated velocity but not this step of acceleration alone', () => {
		// Acceleration is integrated then damped together: (v + a*dt) / (1+damping*dt).
		const result = dampedMove([10, 0], 1, 1000, [10, 0]);

		expect(result.velocity[0]).toBeCloseTo(10);
	});

	it('leaves velocity untouched when damping is zero', () => {
		expect(dampedMove([10, -20], 0, 1000).velocity).toEqual([10, -20]);
	});

	it('reads velocity from the same block offsets the component writes', () => {
		const velocity = new Float32Array(VELOCITY_SIZE);
		velocity[VELOCITY_X_INDEX] = 7;
		velocity[VELOCITY_Y_INDEX] = -7;

		expect(move([0, 0], [velocity[VELOCITY_X_INDEX], velocity[VELOCITY_Y_INDEX]], 1000)).toEqual([7, -7]);
	});

	// Every event the move fired, so a test asserts how many there were as well as what they were about. No
	// position travels; `endedUpAt` reads the shared transform block instead.
	function eventsFrom(velocity: [number, number]): { events: Array<string>, endedUpAt: [number, number] } {
		const events: Array<string> = [];
		const transform = new Float32Array(TRANSFORM_SIZE);
		const velocityBlock = new Float32Array(VELOCITY_SIZE);
		velocityBlock[VELOCITY_X_INDEX] = velocity[0];
		velocityBlock[VELOCITY_Y_INDEX] = velocity[1];

		physicsUpdate({ gameTime: 0, elapsedTime: 1000, tick: 1, getString: () => '', random: testRandom() }, 7, { transform, velocity: velocityBlock }, {}, {
			...callbacks,
			emitSystemEvent(event, entityId) {
				events.push(`${event}.${entityId}`);
			},
			// A move is reported through the batched event alone; the per-entity callbacks must not fire for one too.
			emitEntityEvent(entityId, event) {
				events.push(`${entityId}.${event}`);
			},
			entityComponentChanged(entityId, componentName, prop) {
				events.push(`${entityId}.${componentName}.${String(prop)}`);
			},
		});

		return {
			events,
			endedUpAt: [transform[TRANSFORM_X_INDEX], transform[TRANSFORM_Y_INDEX]],
		};
	}

	describe('reporting the move', () => {

		it('reports the entity that moved once, by id, with the position left in the block', () => {
			const { events, endedUpAt } = eventsFrom([3, -4]);
			expect(events).toEqual([`${POSITION_UPDATED_EVENT}.7`]);
			expect(endedUpAt).toEqual([3, -4]);
		});

		it('reports one move however many axes it moved along', () => {
			// A single-axis move is one report, same as a diagonal one.
			expect(eventsFrom([3, 0]).events).toEqual([`${POSITION_UPDATED_EVENT}.7`]);
			expect(eventsFrom([0, -4]).events).toEqual([`${POSITION_UPDATED_EVENT}.7`]);
		});

		it('says nothing at all about an entity that did not move', () => {
			expect(eventsFrom([0, 0]).events).toEqual([]);
		});

		it('says nothing at all when the run was told not to report', () => {
			// PhysicsSystem sets this from whether anything is listening; the saving is in the worker, not here.
			const transform = new Float32Array(TRANSFORM_SIZE);
			const velocity = new Float32Array(VELOCITY_SIZE);
			velocity[VELOCITY_X_INDEX] = 3;

			const events: Array<string> = [];
			physicsUpdate({ gameTime: 0, elapsedTime: 1000, tick: 1, reportMoves: false, getString: () => '', random: testRandom() }, 7, { transform, velocity }, {}, {
				...callbacks,
				emitSystemEvent(event, entityId) {
					events.push(`${event}.${entityId}`);
				},
			});

			expect(events).toEqual([]);
			// The entity still moved: this silences the report, not the physics.
			expect(transform[TRANSFORM_X_INDEX]).toEqual(3);
		});
	});
});

// The createPhysicsUpdate update, driven against raw blocks like the worker: preRun once, then every entity.
interface Unit {
	x: number
	y: number
	width?: number
	height?: number
	velocityX?: number
	velocityY?: number
	shape?: number
	// Left off, the unit has no bounciness block - the case a game's terrain and walls are.
	bounciness?: number
	sensor?: boolean
	continuousCollisionDetection?: boolean
	accelerationX?: number
	accelerationY?: number
	dead?: boolean
}

// Units default to 10x10, still, colliding with everything, so most only give a position.
function createUnit(unit: Unit, entityId: number): MovingEntity<PhysicsUpdateComponents> {
	const transform = new Float32Array(TRANSFORM_SIZE);
	transform[TRANSFORM_X_INDEX] = unit.x;
	transform[TRANSFORM_Y_INDEX] = unit.y;
	transform[TRANSFORM_WIDTH_INDEX] = unit.width ?? 10;
	transform[TRANSFORM_HEIGHT_INDEX] = unit.height ?? 10;

	const velocity = new Float32Array(VELOCITY_SIZE);
	velocity[VELOCITY_X_INDEX] = unit.velocityX ?? 0;
	velocity[VELOCITY_Y_INDEX] = unit.velocityY ?? 0;

	const body = new Uint32Array(BODY_SIZE);
	body[BODY_FLAGS_INDEX] = (unit.shape ?? SHAPE_RECTANGLE) | (unit.sensor ? BODY_SENSOR_FLAG : 0) | (unit.continuousCollisionDetection ? BODY_CCD_FLAG : 0);
	body[BODY_CATEGORY_INDEX] = DEFAULT_COLLIDE_CATEGORY;
	body[BODY_MASK_INDEX] = DEFAULT_COLLIDE_MASK;

	const entity = new Uint32Array(2);
	entity[DEAD_INDEX] = unit.dead ? 1 : 0;

	const components: PhysicsUpdateComponents & { entity: Uint32Array } = { transform, velocity, body, entity };
	// Only a unit that names a bounciness carries the block, as at runtime.
	if(unit.bounciness !== undefined) {
		const bounciness = new Float32Array(BOUNCINESS_SIZE);
		bounciness[BOUNCINESS_INDEX] = unit.bounciness;
		components.bounciness = bounciness;
	}
	if(unit.accelerationX !== undefined || unit.accelerationY !== undefined) {
		const dynamics = new Float32Array(DYNAMICS_SIZE);
		dynamics[DYNAMICS_ACCELERATION_X_INDEX] = unit.accelerationX ?? 0;
		dynamics[DYNAMICS_ACCELERATION_Y_INDEX] = unit.accelerationY ?? 0;
		dynamics[DYNAMICS_INVERSE_MASS_INDEX] = 1;
		components.dynamics = dynamics;
	}

	return { entityId, components };
}

// A round 10-wide unit.
function circle(unit: Omit<Unit, 'width' | 'height' | 'shape'>): Unit {
	return { ...unit, width: 10, height: 10, shape: SHAPE_CIRCLE };
}

describe('createPhysicsUpdate', () => {
	// What a callback was told, including where the mover had ended up - the position onCollision must trust.
	interface Collision {
		self: number
		other: number
		selfX: number
		selfY: number
		normalX: number
		normalY: number
	}

	// One run over the list in order; entity ids are list positions + 1.
	function run(units: Array<Unit>, elapsedTime = 1000, reportMoves?: boolean) {
		const entities = units.map((unit, index) => createUnit(unit, index + 1));
		const collisions: Array<Collision> = [];
		const changes: Array<string> = [];

		const update = createPhysicsUpdate({
			onCollision(world, self, other, _queries, _callbacks, contact) {
				collisions.push({
					self: self.entityId,
					other: other.entityId,
					selfX: self.components.transform[TRANSFORM_X_INDEX],
					selfY: self.components.transform[TRANSFORM_Y_INDEX],
					normalX: contact.normalX,
					normalY: contact.normalY,
				});
			},
		});

		const world: PhysicsWorld = { gameTime: 0, elapsedTime, tick: 1, reportMoves, getString: () => '', random: testRandom() };
		const queries = { [COLLIDABLE_QUERY]: entities };
		const recording: EntityWorkerSystemCallbacks<PhysicsComponents> = {
			entityComponentChanged(entityId, componentName, prop) {
				changes.push(`${entityId}.${componentName}.${String(prop)}`);
			},
			emitEntityEvent(entityId, event) {
				changes.push(`${entityId}.${event}`);
			},
			emitSystemEvent(event, entityId) {
				changes.push(`${event}.${entityId}`);
			},
			entityDied: () => {},
			addComponent: () => {},
			removeComponent: () => {},
			createEntity: () => {},
		};

		update.preRun!(world, entities, queries, recording);
		for(const entity of entities) {
			update(world, entity.entityId, entity.components, queries, recording);
		}

		return {
			collisions,
			changes,
			// Every pair reported, as [self, other].
			pairs: () => collisions.map(collision => [collision.self, collision.other]),
			// Just what the mover (entity 1) ran into; other entities' calls are noise here.
			hits: () => collisions.filter(collision => collision.self === 1).map(collision => collision.other),
			x: (entityId: number) => entities[entityId - 1].components.transform[TRANSFORM_X_INDEX],
			y: (entityId: number) => entities[entityId - 1].components.transform[TRANSFORM_Y_INDEX],
		};
	}

	it('stops an entity on the edge of what it moved into', () => {
		// 30 apart, 10 wide each, so edges meet at 20 - short of the 25 asked for.
		const result = run([{ x: 0, y: 0, velocityX: 25 }, { x: 30, y: 0 }]);

		expect(result.x(1)).toBeCloseTo(20, 3);
	});

	it('uses accelerated velocity for collision movement', () => {
		const result = run([{ x: 0, y: 0, accelerationX: 25 }, { x: 30, y: 0 }]);

		expect(result.x(1)).toBeCloseTo(20, 3);
		expect(result.pairs()).toEqual([[1, 2]]);
	});

	it('still runs the callback for what it stopped against', () => {
		const result = run([{ x: 0, y: 0, velocityX: 25 }, { x: 30, y: 0 }]);

		// Reported because the move was stopped by it, not because they overlap (they only touch).
		expect(result.pairs()).toEqual([[1, 2]]);
	});

	it('has already put the entity down before the callback runs', () => {
		const result = run([{ x: 0, y: 0, velocityX: 25 }, { x: 30, y: 0 }]);

		// The callback sees the resting position, not the 25 it would have reached.
		expect(result.collisions[0].selfX).toBeCloseTo(20, 3);
		expect(result.collisions[0].selfY).toEqual(0);
	});

	it('reports the contact normal pointing from other towards self', () => {
		const fromLeft = run([{ x: 0, y: 0, velocityX: 25 }, { x: 30, y: 0 }]).collisions[0];
		expect(fromLeft.normalX).toBeCloseTo(-1);
		expect(fromLeft.normalY).toBeCloseTo(0);

		const fromAbove = run([{ x: 0, y: 0, velocityY: 25 }, { x: 0, y: 30 }]).collisions[0];
		expect(fromAbove.normalX).toBeCloseTo(0);
		expect(fromAbove.normalY).toBeCloseTo(-1);
	});

	it('reports the position it stopped at rather than the one it asked for', () => {
		const result = run([{ x: 0, y: 0, velocityX: 25 }, { x: 30, y: 0 }]);

		// One report, only after the final position was known.
		expect(result.changes).toEqual([`${POSITION_UPDATED_EVENT}.1`]);
	});

	it('still stops where it should when the run was told not to report', () => {
		// The sweep and move are physics; turning the report off must leave them unchanged.
		const result = run([{ x: 0, y: 0, velocityX: 25 }, { x: 30, y: 0 }], 1000, false);

		expect(result.x(1)).toBeCloseTo(20, 3);
		expect(result.changes).toEqual([]);
		// The collision callback is not a position report and still runs.
		expect(result.pairs()).toEqual([[1, 2]]);
	});

	it('says nothing about an entity a wall left with nowhere to go', () => {
		// Already touching, so its whole move is taken away and there is nothing to report.
		const result = run([{ x: 0, y: 0, velocityX: 5 }, { x: 10, y: 0 }]);

		expect(result.x(1)).toEqual(0);
		expect(result.changes).toEqual([]);
		expect(result.pairs()).toEqual([[1, 2]]);
	});

	// One decision over everything it lands on: the callback for the far one must not settle where the mover stops.
	it('does not stop inside the near one because it collided with the far one first', () => {
		// The far one is ahead of the near one in the list; stopping at the first found would rest at 18, inside it.
		const result = run([{ x: 0, y: 0, velocityX: 25 }, { x: 28, y: 0 }, { x: 20, y: 0 }]);

		expect(result.x(1)).toBeCloseTo(10, 3);
		// Only the near one is reported; the far one was never reached.
		expect(result.hits()).toEqual([3]);
	});

	it('comes out the same with the near one found first', () => {
		const result = run([{ x: 0, y: 0, velocityX: 25 }, { x: 20, y: 0 }, { x: 28, y: 0 }]);

		expect(result.x(1)).toBeCloseTo(10, 3);
		expect(result.hits()).toEqual([2]);
	});

	it('reports both of two it came to rest against at once', () => {
		// One above, one below the path, near edges level, so it wedges between them at once.
		const result = run([{ x: 0, y: 0, velocityX: 25 }, { x: 30, y: -5 }, { x: 30, y: 5 }]);

		expect(result.x(1)).toBeCloseTo(20, 3);
		expect(result.pairs()).toEqual([[1, 2], [1, 3]]);
	});

	it('leaves an entity that started inside another free to move out of it', () => {
		// Blocking on something it already overlaps would pin it forever, so it moves and takes its callback with it.
		const result = run([{ x: 0, y: 0, velocityX: 2 }, { x: 5, y: 0 }]);

		expect(result.x(1)).toEqual(2);
		expect(result.hits()).toEqual([2]);
	});

	it('passes a mover straight through a sensor while still running its callback', () => {
		// A sensor blocks nothing, so the mover takes its whole 25, and the overlap is still reported.
		const result = run([{ x: 0, y: 0, velocityX: 25 }, { x: 30, y: 0, sensor: true }]);

		expect(result.x(1)).toEqual(25);
		expect(result.hits()).toEqual([2]);
	});

	it('reports the sensor from the overlap rather than as something it stopped against', () => {
		// A sensor is never in the blocking list, so the pair comes from the end-of-move overlap.
		const result = run([{ x: 0, y: 0, velocityX: 25 }, { x: 20, y: 0, sensor: true }]);

		expect(result.hits()).toEqual([2]);
		// The mover ends inside the sensor - its whole 25, not stopped short.
		expect(result.collisions[0].selfX).toEqual(25);
	});

	it('runs the callback for a continuous sensor that flew clean past its target', () => {
		// The bullet-hell case end to end: a 2-wide sensor stepping 60 past a 1-thick target. Its whole move is
		// taken (a sensor is stopped by nothing), but its swept path is tested, so the callback still fires.
		const bullet = { x: 0, y: 0, width: 2, height: 2, velocityX: 60, sensor: true, continuousCollisionDetection: true };
		const target = { x: 50, y: 0, width: 1, height: 40 };
		const result = run([bullet, target]);

		expect(result.x(1)).toEqual(60);
		expect(result.hits()).toEqual([2]);
		// Evaluated where the sensor first touched the wall, not at x=60 after it had passed to the far side.
		expect(result.collisions[0].normalX).toBeCloseTo(-1);
		expect(result.collisions[0].normalY).toBeCloseTo(0);
	});

	it('says nothing about the same sensor when it is not continuous', () => {
		// Without the flag the sensor is only tested where its step ends, past the target, so nothing is reported.
		const bullet = { x: 0, y: 0, width: 2, height: 2, velocityX: 60, sensor: true };
		const target = { x: 50, y: 0, width: 1, height: 40 };
		const result = run([bullet, target]);

		expect(result.x(1)).toEqual(60);
		expect(result.hits()).toEqual([]);
	});

	it('stops a continuous solid on the thin wall it would otherwise tunnel through', () => {
		// The same geometry with a solid mover: it is swept along its path and comes to rest on the near face.
		const mover = { x: 0, y: 0, width: 2, height: 2, velocityX: 60, continuousCollisionDetection: true };
		const wall = { x: 50, y: 0, width: 1, height: 40 };
		const result = run([mover, wall]);

		expect(result.x(1)).toBeCloseTo(48.5, 3);
		expect(result.hits()).toEqual([2]);
	});

	it('still reports two entities that are simply sitting on top of each other', () => {
		// Neither moves, so this is the overlap check. Both find the pair; only the first to look reports it.
		const result = run([{ x: 0, y: 0 }, { x: 5, y: 0 }]);

		expect(result.pairs()).toEqual([[1, 2]]);
	});

	it('reports a head-on pair once, from whichever side reached the contact first', () => {
		// The mover claims the contact, so the entity it ran into does not report the same pair on its own turn.
		const result = run([{ x: 0, y: 0, velocityX: 25 }, { x: 30, y: 0, velocityX: -5 }]);

		expect(result.pairs()).toEqual([[1, 2]]);
	});

	it('gives the entity that moves first the clear road', () => {
		// 30 apart, each asking 12 towards the other: the first gets its whole move, the second stops against it.
		const result = run([{ x: 0, y: 0, velocityX: 12 }, { x: 30, y: 0, velocityX: -12 }]);

		expect(result.x(1)).toEqual(12);
		expect(result.x(2)).toBeCloseTo(22, 3);
		expect(result.pairs()).toEqual([[2, 1]]);
	});

	it('stops a move along y the same way', () => {
		const result = run([{ x: 0, y: 0, velocityY: -25 }, { x: 0, y: -30 }]);

		expect(result.y(1)).toBeCloseTo(-20, 3);
		expect(result.changes).toEqual([`${POSITION_UPDATED_EVENT}.1`]);
	});

	// Sweeping is not turned on by the callback: coming to rest is physics, the callback is the game's response.
	// A world of walls and terrain wants the first without the second.
	describe('with no onCollision', () => {
		const ignored: EntityWorkerSystemCallbacks = {
			entityComponentChanged: () => {},
			emitEntityEvent: () => {},
			emitSystemEvent: () => {},
			entityDied: () => {},
			addComponent: () => {},
			removeComponent: () => {},
			createEntity: () => {},
		};

		// The same single run as `run`, on an update built with nothing asked of it.
		function runWithoutCallback(units: Array<Unit>, elapsedTime = 1000) {
			const entities = units.map((unit, index) => createUnit(unit, index + 1));
			const update = createPhysicsUpdate();

			const world: PhysicsWorld = { gameTime: 0, elapsedTime, tick: 1, getString: () => '', random: testRandom() };
			const queries = { [COLLIDABLE_QUERY]: entities };

			update.preRun!(world, entities, queries, ignored);
			for(const entity of entities) {
				update(world, entity.entityId, entity.components, queries, ignored);
			}

			return (entityId: number) => entities[entityId - 1].components.transform[TRANSFORM_X_INDEX];
		}

		it('still stops an entity on the edge of what it moved into', () => {
			expect(runWithoutCallback([{ x: 0, y: 0, velocityX: 25 }, { x: 30, y: 0 }])(1)).toBeCloseTo(20, 3);
		});

		it('still leaves an entity with nowhere to go exactly where it is', () => {
			expect(runWithoutCallback([{ x: 0, y: 0, velocityX: 5 }, { x: 10, y: 0 }])(1)).toEqual(0);
		});

		it('still moves an entity that has nothing in its way', () => {
			expect(runWithoutCallback([{ x: 0, y: 0, velocityX: 25 }, { x: 300, y: 0 }])(1)).toEqual(25);
		});

		it('asks for the collidable query, which is what the sweep is searched through', () => {
			// PhysicsSystem reads this to decide whether to gather the query at all.
			expect(createPhysicsUpdate().physics.collision).toEqual(true);
		});
	});

	// An entity can be killed by earlier onCollision callback or another worker
	describe('with something already dead in the way', () => {
		it('does not stop against a dead entity', () => {
			// The wall that would stop the mover at 20, but dead: it sails its whole 25 through the corpse.
			const result = run([{ x: 0, y: 0, velocityX: 25 }, { x: 30, y: 0, dead: true }]);

			expect(result.x(1)).toEqual(25);
		});

		it('runs no collision callback for a dead entity it moves over', () => {
			const result = run([{ x: 0, y: 0, velocityX: 25 }, { x: 30, y: 0, dead: true }]);

			expect(result.hits()).toEqual([]);
		});

		it('still stops against a live entity beyond a dead one', () => {
			// A dead one where the mover would stop and a live one past it: it passes through the corpse to the wall.
			const result = run([{ x: 0, y: 0, velocityX: 45 }, { x: 30, y: 0, dead: true }, { x: 50, y: 0 }]);

			expect(result.x(1)).toBeCloseTo(40, 3);
			expect(result.hits()).toEqual([3]);
		});

		it('does not report a dead entity a still one is sitting on top of', () => {
			// The live one skips the dead one it overlaps, and the dead one does not run.
			const result = run([{ x: 0, y: 0 }, { x: 5, y: 0, dead: true }]);

			expect(result.pairs()).toEqual([]);
		});

		// A dead entity that is itself a mover, killed this run but not yet dropped: it must not move or run its
		// callbacks, where it would be killed again.
		it('does not move a dead entity or run its callbacks', () => {
			const result = run([{ x: 0, y: 0, velocityX: 25, dead: true }, { x: 5, y: 0 }]);

			expect(result.x(1)).toEqual(0);
			expect(result.hits()).toEqual([]);
			// The live one skips the dead mover it overlaps, so no pair at all.
			expect(result.pairs()).toEqual([]);
		});
	});

	it('stops short by the same fraction however long the run is', () => {
		// The stop is a place, not a share of the move, so a half-time run ends at the same edge if it can reach it.
		expect(run([{ x: 0, y: 0, velocityX: 50 }, { x: 30, y: 0 }], 500).x(1)).toBeCloseTo(20, 3);
		// A run too short to reach it is not stopped.
		expect(run([{ x: 0, y: 0, velocityX: 50 }, { x: 30, y: 0 }], 100).x(1)).toEqual(5);
	});
});

// One run of a bounce-only update. Returns each entity's ending velocity, where the flip shows up.
function runBounce(units: Array<Unit>, elapsedTime = 1000, stopVelocityOnContact = false) {
	const entities = units.map((unit, index) => createUnit(unit, index + 1));
	const update = createPhysicsUpdate({ stopVelocityOnContact });

	const world: PhysicsWorld = { gameTime: 0, elapsedTime, tick: 1, getString: () => '', random: testRandom() };
	const queries = { [COLLIDABLE_QUERY]: entities };
	const ignored: EntityWorkerSystemCallbacks = {
		entityComponentChanged: () => {},
		emitEntityEvent: () => {},
		emitSystemEvent: () => {},
		entityDied: () => {},
		addComponent: () => {},
		removeComponent: () => {},
		createEntity: () => {},
	};

	update.preRun!(world, entities, queries, ignored);
	for(const entity of entities) {
		update(world, entity.entityId, entity.components, queries, ignored);
	}

	return {
		velocityX: (entityId: number) => entities[entityId - 1].components.velocity[VELOCITY_X_INDEX],
		velocityY: (entityId: number) => entities[entityId - 1].components.velocity[VELOCITY_Y_INDEX],
	};
}

function runDamage(health: Record<number, number>) {
	const entities = [
		createUnit({ x: 0, y: 0, velocityX: 25, bounciness: 1 }, 1),
		createUnit({ x: 30, y: 0, velocityX: -5, bounciness: 1 }, 2),
	];
	const remaining = { ...health };
	// Every kill the callback claimed, in order, so claiming one twice is visible rather than idempotent.
	const deaths: Array<number> = [];
	function damage(entityId: number, entity: Uint32Array | undefined) {
		remaining[entityId] -= 1;
		if(remaining[entityId] <= 0 && entity) {
			entity[DEAD_INDEX] = 1;
			deaths.push(entityId);
		}
	}

	const update = createPhysicsUpdate({
		onCollision(_world, self, other) {
			damage(self.entityId, self.components.entity);
			damage(other.entityId, other.components.entity);
		},
	});

	const world: PhysicsWorld = { gameTime: 0, elapsedTime: 1000, tick: 1, getString: () => '', random: testRandom() };
	const queries = { [COLLIDABLE_QUERY]: entities };
	const ignored: EntityWorkerSystemCallbacks = {
		entityComponentChanged: () => {},
		emitEntityEvent: () => {},
		emitSystemEvent: () => {},
		entityDied: () => {},
		addComponent: () => {},
		removeComponent: () => {},
		createEntity: () => {},
	};

	update.preRun!(world, entities, queries, ignored);
	for(const entity of entities) {
		update(world, entity.entityId, entity.components, queries, ignored);
	}

	return {
		deaths,
		velocityX: (entityId: number) => entities[entityId - 1].components.velocity[VELOCITY_X_INDEX],
	};
}

// The native bounce from a bounciness block, no onCollision: physics turning an entity around on contact.
describe('createPhysicsUpdate bounce', () => {

	it('flips the velocity of a full-bounciness unit that runs head-on into a wall', () => {
		// At bounciness 1 the whole velocity into the face comes back.
		const result = runBounce([{ x: 0, y: 0, velocityX: 25, bounciness: 1 }, { x: 30, y: 0 }]);

		expect(result.velocityX(1)).toBeCloseTo(-25, 3);
		expect(result.velocityY(1)).toEqual(0);
	});

	it('keeps half the speed at bounciness 0.5', () => {
		const result = runBounce([{ x: 0, y: 0, velocityX: 25, bounciness: 0.5 }, { x: 30, y: 0 }]);

		expect(result.velocityX(1)).toBeCloseTo(-12.5, 3);
	});

	it('cancels the velocity into the surface at bounciness 0', () => {
		// Nothing bounces: the velocity into the wall is removed and the mover rests against it.
		const result = runBounce([{ x: 0, y: 0, velocityX: 25, bounciness: 0 }, { x: 30, y: 0 }]);

		expect(result.velocityX(1)).toBeCloseTo(0, 3);
	});

	it('keeps the velocity along the surface and only flips the part into it', () => {
		// A glancing hit on a tall wall: x into the face reverses, y along it is left alone.
		const result = runBounce([{ x: 0, y: 0, velocityX: 25, velocityY: 40, bounciness: 1 }, { x: 30, y: 0, height: 200 }]);

		expect(result.velocityX(1)).toBeCloseTo(-25, 3);
		expect(result.velocityY(1)).toBeCloseTo(40, 3);
	});

	it('bounces two circles apart along the line between their centres', () => {
		// The contact normal between two circles is the line joining their centres.
		const result = runBounce([
			circle({ x: 0, y: 0, velocityX: 20, bounciness: 1 }),
			circle({ x: 12, y: 0 }),
		]);

		expect(result.velocityX(1)).toBeCloseTo(-20, 3);
	});

	it('leaves a unit with no bounciness block moving as it was, merely stopped short', () => {
		// A game's walls and terrain: stopped by the sweep, but nothing turns the velocity around.
		const result = runBounce([{ x: 0, y: 0, velocityX: 25 }, { x: 30, y: 0 }]);

		expect(result.velocityX(1)).toEqual(25);
	});

	it('optionally removes only the velocity into a solid surface without a bounciness block', () => {
		const result = runBounce([{ x: 0, y: 0, velocityX: 25, velocityY: 40 }, { x: 30, y: 0, height: 200 }], 1000, true);

		expect(result.velocityX(1)).toBeCloseTo(0, 3);
		expect(result.velocityY(1)).toBeCloseTo(40, 3);
	});

	it('keeps bounciness behavior when the solid-contact option is enabled', () => {
		const result = runBounce([{ x: 0, y: 0, velocityX: 25, bounciness: 1 }, { x: 30, y: 0 }], 1000, true);

		expect(result.velocityX(1)).toBeCloseTo(-25, 3);
	});

	it('does not stop an unbouncy unit against a sensor when the option is enabled', () => {
		const result = runBounce([{ x: 0, y: 0, velocityX: 25 }, { x: 30, y: 0, sensor: true }], 1000, true);

		expect(result.velocityX(1)).toEqual(25);
	});

	// Two bouncy units closing head-on, each losing 1 health to the contact and dying at 0 - the shape of a game
	// built on the one-call-per-pair contract. The far unit is slow enough not to overshoot the near one once it
	// has been turned around, which would hide the second half of the pair behind the tunnelling gap.
	describe('with a callback that damages both sides and kills at zero', () => {
		it('claims each death once when both die of the contact', () => {
			const result = runDamage({ 1: 1, 2: 1 });

			expect(result.deaths).toEqual([1, 2]);
		});

		it('bounces the survivor when the entity that hit it dies', () => {
			// The bounce lands before the callback, so the survivor is already turned around when its killer dies
			// and drops out of the tree - where the old one-sided bounce left it flying on through the corpse.
			const result = runDamage({ 1: 1, 2: 5 });

			expect(result.deaths).toEqual([1]);
			expect(result.velocityX(2)).toBeCloseTo(5, 3);
		});

		it('bounces the survivor when the entity it hit dies', () => {
			const result = runDamage({ 1: 5, 2: 1 });

			expect(result.deaths).toEqual([2]);
			expect(result.velocityX(1)).toBeCloseTo(-25, 3);
		});

		it('bounces both and kills neither when both live', () => {
			const result = runDamage({ 1: 5, 2: 5 });

			expect(result.deaths).toEqual([]);
			expect(result.velocityX(1)).toBeCloseTo(-25, 3);
			expect(result.velocityX(2)).toBeCloseTo(5, 3);
		});
	});

	it('does not bounce a full-bounciness unit off a sensor', () => {
		// Nothing bounces off a sensor, so the mover keeps its heading and sails through.
		const result = runBounce([{ x: 0, y: 0, velocityX: 25, bounciness: 1 }, { x: 30, y: 0, sensor: true }]);

		expect(result.velocityX(1)).toEqual(25);
	});

	it('bounces the unit that was run into, which took its own turn first and found nothing', () => {
		// The crawler runs before the mover reaches it, so its own sweep is clear; by the time it is hit the two
		// only touch, which the overlap test never reports. The contact has to turn both around at once or the
		// crawler keeps heading in and the pair never separates.
		const result = runBounce([
			{ x: 30, y: 0, velocityX: -0.5, bounciness: 1 },
			{ x: 0, y: 0, velocityX: 25, bounciness: 1 },
		]);

		expect(result.velocityX(1)).toBeCloseTo(0.5, 3);
		expect(result.velocityX(2)).toBeCloseTo(-25, 3);
	});

	it('bounces the unit that was run into even when the mover does not bounce itself', () => {
		// Bounciness belongs to whichever side carries it, so a dead-weight mover still sends a bouncy unit back.
		const result = runBounce([
			{ x: 30, y: 0, velocityX: -0.5, bounciness: 1 },
			{ x: 0, y: 0, velocityX: 25 },
		]);

		expect(result.velocityX(1)).toBeCloseTo(0.5, 3);
		expect(result.velocityX(2)).toEqual(25);
	});

	it('does not bounce a unit a second time on its own turn', () => {
		// Both were turned around by the first contact; the second one to run must not reflect back into the first.
		const result = runBounce([
			{ x: 0, y: 0, velocityX: 25, bounciness: 1 },
			{ x: 30, y: 0, velocityX: -25, bounciness: 1 },
		]);

		expect(result.velocityX(1)).toBeCloseTo(-25, 3);
		expect(result.velocityX(2)).toBeCloseTo(25, 3);
	});
});

// Records the entityDied ids a run fired, with the rest of the callbacks inert.
function deathRecordingCallbacks(died: Array<number>): EntityWorkerSystemCallbacks<PhysicsComponents> {
	return {
		entityComponentChanged: () => {},
		emitEntityEvent: () => {},
		emitSystemEvent: () => {},
		entityDied: id => died.push(id),
		addComponent: () => {},
		removeComponent: () => {},
		createEntity: () => {},
	};
}

// One run of an update over the entities in order, driven like the worker: preRun, then each entity.
function runOnce(
	update: ReturnType<typeof createPhysicsUpdate>,
	world: PhysicsWorld,
	entities: Array<MovingEntity<PhysicsUpdateComponents>>,
	callbacks: EntityWorkerSystemCallbacks<PhysicsComponents>,
) {
	const queries = { [COLLIDABLE_QUERY]: entities };
	update.preRun!(world, entities, queries, callbacks);
	for(const entity of entities) {
		update(world, entity.entityId, entity.components, queries, callbacks);
	}
}

// A fast continuous sensor that steps clean past a solid target in one run: without ccd it would tunnel, with it
// the swept path catches the target and the callback kills it.
function bulletAndTarget(): Array<MovingEntity<PhysicsUpdateComponents>> {
	const bullet = createUnit(circle({ x: 0, y: 0, velocityX: 100, sensor: true, continuousCollisionDetection: true }), 1);
	const target = createUnit({ x: 50, y: 0, width: 10, height: 10 }, 2);

	return [bullet, target];
}

// dieAtImpact defers a fatal contact by a run so the render plays the last stride onto the impact point, instead
// of a fast continuous mover blinking out a step short of what it hit.
describe('death interpolation', () => {
	it('marks the mover dying and ends its move on the impact point rather than the overshoot', () => {
		const died: Array<number> = [];
		const update = createPhysicsUpdate({
			onCollision(world, self, other) {
				world.dieAtImpact?.(self, other);
			},
		});
		const entities = bulletAndTarget();
		const [bullet] = entities;

		runOnce(update, { gameTime: 0, elapsedTime: 1000, tick: 1, getString: () => '', random: testRandom() }, entities, deathRecordingCallbacks(died));

		expect(isDying(bullet.components.body!)).toBe(true);
		// Target left edge is 45, bullet radius 5, so first contact is at centre 40 - not the 100 the sensor swept to.
		expect(bullet.components.transform[TRANSFORM_X_INDEX]).toBeCloseTo(40, 0);
		// Death is deferred: it is not removed on the run it struck.
		expect(died).toEqual([]);
	});

	it('kills the entity on its next run and never resolves a second contact against it', () => {
		const died: Array<number> = [];
		const update = createPhysicsUpdate({
			onCollision(world, self, other) {
				world.dieAtImpact?.(self, other);
			},
		});
		const callbacks = deathRecordingCallbacks(died);
		const entities = bulletAndTarget();

		runOnce(update, { gameTime: 0, elapsedTime: 1000, tick: 1, getString: () => '', random: testRandom() }, entities, callbacks);
		runOnce(update, { gameTime: 0, elapsedTime: 1000, tick: 2, getString: () => '', random: testRandom() }, entities, callbacks);

		// Removed once, by id, on the run after impact - and only once, since a dying body is left out of the tree.
		expect(died).toEqual([1]);
	});

	it('leaves an ordinary kill (no dieAtImpact) untouched', () => {
		// The fallback path a game keeps for safety still removes on the spot.
		const died: Array<number> = [];
		const update = createPhysicsUpdate({
			onCollision(_world, self, _other, _queries, callbacks) {
				callbacks.entityDied(self.entityId);
			},
		});
		const entities = bulletAndTarget();

		runOnce(update, { gameTime: 0, elapsedTime: 1000, tick: 1, getString: () => '', random: testRandom() }, entities, deathRecordingCallbacks(died));

		expect(isDying(entities[0].components.body!)).toBe(false);
		expect(died).toEqual([1]);
	});
});

describe('worker memory', () => {
	it('marks every physics update as needing the heap, since moving a body updates the spatial map', () => {
		expect(physicsUpdate.requiresHeap).toBe(true);
		expect(createPhysicsUpdate().requiresHeap).toBe(true);
	});
});
