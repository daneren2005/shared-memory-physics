import { TRANSFORM_SIZE, TRANSFORM_WIDTH_INDEX, TRANSFORM_HEIGHT_INDEX, TRANSFORM_X_INDEX, TRANSFORM_Y_INDEX } from '../../components/transform-component-constants';
import { VELOCITY_SIZE, VELOCITY_X_INDEX, VELOCITY_Y_INDEX } from '../../components/velocity-component-constants';
import CrowdSteering from '../crowd-steering';

const STEP_MS = 50;

function mover(entityId: number, x: number, y: number, width = 10) {
	const transform = new Float32Array(TRANSFORM_SIZE);
	transform[TRANSFORM_X_INDEX] = x;
	transform[TRANSFORM_Y_INDEX] = y;
	transform[TRANSFORM_WIDTH_INDEX] = width;
	transform[TRANSFORM_HEIGHT_INDEX] = width;
	return { entityId, components: { transform, velocity: new Float32Array(VELOCITY_SIZE) } };
}
type Mover = ReturnType<typeof mover>;

function steer(crowd: CrowdSteering, { entityId, components }: Mover, wantedX: number, wantedY: number) {
	crowd.steer(entityId, components.transform, components.velocity, wantedX, wantedY);
	return { x: components.velocity[VELOCITY_X_INDEX], y: components.velocity[VELOCITY_Y_INDEX] };
}

function advance({ components: { transform, velocity } }: Mover) {
	transform[TRANSFORM_X_INDEX] += velocity[VELOCITY_X_INDEX] * STEP_MS / 1000;
	transform[TRANSFORM_Y_INDEX] += velocity[VELOCITY_Y_INDEX] * STEP_MS / 1000;
}

function speedBehind(width: number) {
	const crowd = new CrowdSteering({ spread: 0, turnTime: 0 });
	const back = mover(1, 0, 0);
	const front = mover(2, 16, 0, width);
	crowd.begin([back, front], STEP_MS);
	return steer(crowd, back, 60, 0).x;
}

function speedAfterTurning(turnTime: number, stepMs: number) {
	const crowd = new CrowdSteering({ turnTime });
	const alone = mover(1, 0, 0);
	for(let time = 0; time < 200; time += stepMs) {
		crowd.begin([alone], stepMs);
		// Kept on the move, or it would count as held up.
		alone.components.transform[TRANSFORM_X_INDEX] += steer(crowd, alone, 60, 0).x * stepMs / 1000;
	}
	return alone.components.velocity[VELOCITY_X_INDEX];
}

function speedFollowing(solid: boolean) {
	const crowd = new CrowdSteering({ solid, turnTime: 0 });
	const [back, front] = [mover(1, 0, 0), mover(2, 8, 0)];
	for(let i = 0; i < 2; i++) {
		front.components.transform[TRANSFORM_X_INDEX] += 3;
		crowd.begin([back, front], STEP_MS);
	}
	return steer(crowd, back, 60, 0).x;
}

describe('CrowdSteering', () => {
	it('brings a mover on its own up to the velocity asked for, dead straight', () => {
		const crowd = new CrowdSteering();
		const alone = mover(1, 0, 0);
		for(let i = 0; i < 60; i++) {
			crowd.begin([alone], STEP_MS);
			expect(steer(crowd, alone, 60, 0).y).toBe(0);
			advance(alone);
		}
		expect(alone.components.velocity[VELOCITY_X_INDEX]).toBeCloseTo(60, 1);
	});

	it('writes the velocity asked for before the first run, and at a standstill', () => {
		const crowd = new CrowdSteering();
		const one = mover(1, 0, 0);
		expect(steer(crowd, one, 60, 5)).toEqual({ x: 60, y: 5 });
		crowd.begin([one, mover(2, 8, 0)], STEP_MS);
		expect(steer(crowd, one, 0, 0)).toEqual({ x: 0, y: 0 });
	});

	it('steps out of a line it would otherwise file along, never faster than asked', () => {
		const crowd = new CrowdSteering();
		const line = [mover(1, 0, 0), mover(2, 14, 0), mover(3, 28, 0)];
		crowd.begin(line, STEP_MS);
		const [back, middle, front] = line.map(each => steer(crowd, each, 60, 0));
		expect(Math.abs(back.y)).toBeGreaterThan(1);
		expect(Math.sign(middle.y)).toBe(-Math.sign(back.y));
		expect(front.y).toBeCloseTo(0);
		for(const { x, y } of [back, middle, front]) {
			expect(Math.hypot(x, y)).toBeLessThanOrEqual(60.001);
		}
	});

	it('does not press into a neighbour that says it is leaving but has not moved', () => {
		const crowd = new CrowdSteering({ spread: 0, turnTime: 0 });
		const back = mover(1, 0, 0);
		const front = mover(2, 10.5, 0);
		front.components.velocity[VELOCITY_X_INDEX] = 60;
		crowd.begin([back, front], STEP_MS);
		crowd.begin([back, front], STEP_MS);
		expect(steer(crowd, back, 60, 0).x).toBeCloseTo(0);
		// Once it really goes, there is room to follow.
		front.components.transform[TRANSFORM_X_INDEX] += 3;
		crowd.begin([back, front], STEP_MS);
		expect(steer(crowd, back, 60, 0).x).toBeGreaterThan(20);
	});

	it('goes by how wide each mover is', () => {
		expect(speedBehind(10)).toBeGreaterThan(20);
		expect(speedBehind(20)).toBeLessThan(10);
	});

	it('backs apart movers on the very same spot', () => {
		const crowd = new CrowdSteering();
		const pair = [mover(1, 0, 0), mover(2, 0, 0)];
		for(let i = 0; i < 40; i++) {
			crowd.begin(pair, STEP_MS);
			pair.forEach(each => steer(crowd, each, 0, 60));
			pair.forEach(advance);
		}
		const [a, b] = pair.map(({ components: { transform } }) => transform);
		expect(Math.hypot(a[TRANSFORM_X_INDEX] - b[TRANSFORM_X_INDEX], a[TRANSFORM_Y_INDEX] - b[TRANSFORM_Y_INDEX])).toBeGreaterThanOrEqual(10);
	});

	it('only turns as quickly as it is told to, however long the steps are', () => {
		expect(speedAfterTurning(0, 200)).toBeCloseTo(60);
		expect(speedAfterTurning(200, 50)).toBeCloseTo(60 * (1 - Math.exp(-1)));
		expect(speedAfterTurning(200, 100)).toBeCloseTo(speedAfterTurning(200, 50));
	});

	it('does not swing back and forth in a crowd squeezing together', () => {
		const crowd = new CrowdSteering({ solid: false });
		const movers = Array.from({ length: 60 }, (_, i) => mover(i + 1, (i % 6) * 12 + (i * 7 % 5), Math.floor(i / 6) * 12 + (i * 3 % 5)));
		let reversals = 0;
		for(let step = 0; step < 200; step++) {
			crowd.begin(movers, STEP_MS);
			for(const each of movers) {
				const { transform, velocity } = each.components;
				const [beforeX, beforeY] = velocity;
				// All after the same spot far off, so they converge.
				const distance = Math.hypot(1000 - transform[TRANSFORM_X_INDEX], 30 - transform[TRANSFORM_Y_INDEX]);
				const { x, y } = steer(crowd, each, (1000 - transform[TRANSFORM_X_INDEX]) / distance * 60, (30 - transform[TRANSFORM_Y_INDEX]) / distance * 60);
				if(x * beforeX + y * beforeY < 0) {
					reversals++;
				}
			}
			movers.forEach(advance);
		}
		expect(reversals).toBe(0);
	});

	it('keeps pace with a mover ahead going just as fast, unless they are solid', () => {
		expect(speedFollowing(false)).toBeGreaterThan(speedFollowing(true) + 5);
	});

	it('spreads out movers that stopped on top of each other, then leaves them be', () => {
		const crowd = new CrowdSteering({ solid: false });
		const pile = Array.from({ length: 12 }, (_, i) => mover(i + 1, i % 3, i % 2));
		const settle = () => {
			crowd.begin(pile, STEP_MS);
			pile.forEach(({ entityId, components: { transform, velocity } }) => crowd.settle(entityId, transform, velocity, 40));
			pile.forEach(({ components: { velocity } }) => expect(Math.hypot(velocity[VELOCITY_X_INDEX], velocity[VELOCITY_Y_INDEX])).toBeLessThanOrEqual(40.001));
			pile.forEach(advance);
		};
		for(let i = 0; i < 200; i++) {
			settle();
		}
		for(const { entityId, components: { transform, velocity } } of pile) {
			expect(Math.hypot(velocity[VELOCITY_X_INDEX], velocity[VELOCITY_Y_INDEX])).toBeLessThan(1);
			const nearest = Math.min(...pile.filter(other => other.entityId !== entityId).map(({ components: { transform: other } }) =>
				Math.hypot(other[TRANSFORM_X_INDEX] - transform[TRANSFORM_X_INDEX], other[TRANSFORM_Y_INDEX] - transform[TRANSFORM_Y_INDEX])));
			expect(nearest).toBeGreaterThan(8.5);
		}
	});

	it('leaves out movers the filter does not want', () => {
		const crowd = new CrowdSteering({ turnTime: 0 });
		const [one, other] = [mover(1, 0, 0), mover(2, 11, 0)];
		crowd.begin([one, other], STEP_MS);
		const { transform, velocity } = one.components;
		crowd.steer(1, transform, velocity, 60, 0, ({ entityId }) => entityId !== 2);
		expect([...velocity.subarray(0, 2)]).toEqual([60, 0]);
	});

	it('sidesteps a mover that tries to move and gets nowhere', () => {
		const crowd = new CrowdSteering();
		const stuck = mover(1, 0, 0);
		const ways = new Set<number>();
		for(let i = 0; i < 30; i++) {
			crowd.begin([stuck], STEP_MS);
			ways.add(Math.sign(Math.round(steer(crowd, stuck, 60, 0).y)));
		}
		expect(ways).toEqual(new Set([-1, 0, 1]));
	});
});
