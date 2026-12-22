import type { EntityUpdateComponents } from '@daneren2005/shared-memory-ecs';
import { TRANSFORM_WIDTH_INDEX, TRANSFORM_X_INDEX, TRANSFORM_Y_INDEX } from '../components/transform-component-constants';
import { VELOCITY_X_INDEX, VELOCITY_Y_INDEX } from '../components/velocity-component-constants';
import SpatialIndex, { type SpatialFilter } from '../systems/spatial-index';

export interface CrowdSteeringOptions {
	// How hard movers steer away from each other. 0 only keeps solid movers from pressing together.
	spread?: number
	// Whether physics stops these movers against each other, so they have to be steered round contacts too.
	solid?: boolean
	// Milliseconds a mover takes to come most of the way round to a new heading. Shorter dodges quicker, but movers packed
	// together twitch from side to side. 0 turns at once.
	turnTime?: number
}

const DEFAULT_SPREAD = 2;
const DEFAULT_TURN_MS = 250;
// How far apart movers try to stay, centre to centre, as a multiple of how close they can get.
const PERSONAL_SPACE = 2;
const MAX_NEIGHBORS = 8;
// How much of a push from in front slows a mover down. Any more and a queue backs away from its own front.
const YIELD = 0.4;
// Slower than this share of its speed, a mover counts as held up.
const BLOCKED = 0.05;
// A held-up mover switches between left, straight on and right every 2^3 runs.
const RETRY_SHIFT = 3;
// A mover is usually wedged between two or three others, and turning off one can turn it into the next.
const CONTACT_PASSES = 3;
// Room kept between movers, so rounding does not leave them overlapping, which physics treats as blocked.
const SKIN = 1.05;
// Share of the way into each other two stopped movers can stay, so they come to rest rather than nudge each other forever.
const SETTLED = 0.1;

interface Motion {
	x: number
	y: number
	velocityX: number
	velocityY: number
}

// Steers movers around each other on the way to wherever each is going. Call `begin` once a run (from `preRun`), then
// `steer` for each mover in place of writing its velocity. Keep one per world: it remembers where everyone was.
export default class CrowdSteering {
	spread: number;
	solid: boolean;
	turnTime: number;
	private index: SpatialIndex | undefined;
	private widest = 0;
	private seconds = 0;
	private runs = 0;
	// How each mover really moved since the last run. A blocked mover's velocity still says where it is trying to go, and
	// a crowd that believes it presses up against movers that are not getting out of the way.
	private motions = new Map<number, Motion>();

	constructor({ spread = DEFAULT_SPREAD, solid = true, turnTime = DEFAULT_TURN_MS }: CrowdSteeringOptions = {}) {
		this.spread = spread;
		this.solid = solid;
		this.turnTime = turnTime;
	}

	// `movers` is everyone to steer around, including any standing still. `elapsedTime` is the run's, in milliseconds.
	begin(movers: Iterable<{ entityId: number, components: EntityUpdateComponents }>, elapsedTime: number): void {
		const list = [...movers];
		this.index = new SpatialIndex(list);
		this.seconds = elapsedTime / 1000;
		this.runs++;
		this.widest = 0;
		const motions = new Map<number, Motion>();
		for(const { entityId, components } of list) {
			const { transform } = components;
			if(!transform) {
				continue;
			}
			const x = transform[TRANSFORM_X_INDEX];
			const y = transform[TRANSFORM_Y_INDEX];
			const previous = this.seconds > 0 ? this.motions.get(entityId) : undefined;
			motions.set(entityId, {
				x,
				y,
				velocityX: previous ? (x - previous.x) / this.seconds : 0,
				velocityY: previous ? (y - previous.y) / this.seconds : 0,
			});
			this.widest = Math.max(this.widest, transform[TRANSFORM_WIDTH_INDEX]);
		}
		this.motions = motions;
	}

	// Writes the velocity that goes the way (wantedX, wantedY) asks but around the movers nearby, never any faster than
	// it. `filter` picks which of them matter to this mover.
	steer(entityId: number, transform: Float32Array, velocity: Float32Array, wantedX: number, wantedY: number, filter?: SpatialFilter): void {
		const { index, seconds, spread } = this;
		const speed = Math.hypot(wantedX, wantedY);
		if(!index || speed === 0 || !(seconds > 0) || (spread <= 0 && !this.solid)) {
			velocity[VELOCITY_X_INDEX] = wantedX;
			velocity[VELOCITY_Y_INDEX] = wantedY;
			return;
		}
		const x = transform[TRANSFORM_X_INDEX];
		const y = transform[TRANSFORM_Y_INDEX];
		const width = transform[TRANSFORM_WIDTH_INDEX];
		const forwardX = wantedX / speed;
		const forwardY = wantedY / speed;
		// Movers in a line push each other only along it, so each needs a side of its own to step out to.
		const side = entityId % 2 === 0 ? 1 : -1;

		// The search measures to a neighbour's box, half its width nearer than its centre.
		const reach = (width + this.widest) / 2 * PERSONAL_SPACE - this.widest / 2;
		const neighbors = index.findNearby(x, y, MAX_NEIGHBORS, reach, other => other.entityId !== entityId && (!filter || filter(other)));
		let ahead = 0;
		let sideways = 0;
		for(const other of neighbors) {
			const dx = other.components.transform[TRANSFORM_X_INDEX] - x;
			const dy = other.components.transform[TRANSFORM_Y_INDEX] - y;
			const distance = Math.hypot(dx, dy);
			const space = (width + other.components.transform[TRANSFORM_WIDTH_INDEX]) / 2 * PERSONAL_SPACE;
			const push = 1 - distance / space;
			if(!(push > 0)) {
				continue;
			}
			const inFront = distance > 0 ? (dx * forwardX + dy * forwardY) / distance : 0;
			const beside = distance > 0 ? (dy * forwardX - dx * forwardY) / distance : 0;
			sideways -= beside * push;
			if(inFront > 0) {
				ahead += inFront * push * this.closing(other.entityId, forwardX, forwardY, speed);
				sideways += side * inFront * push * 0.5;
			}
		}

		let velocityX = velocity[VELOCITY_X_INDEX];
		let velocityY = velocity[VELOCITY_Y_INDEX];
		// A sidestep can lead into a wall, so a mover that tried to move and went nowhere tries each side in turn.
		const own = this.motions.get(entityId);
		const blocked = !!own && Math.hypot(velocityX, velocityY) >= speed * BLOCKED && Math.hypot(own.velocityX, own.velocityY) < speed * BLOCKED;
		const forward = 1 - Math.min(1, ahead * spread) * YIELD;
		const across = blocked ? ((this.runs >> RETRY_SHIFT) + entityId) % 3 - 1 : Math.max(-1, Math.min(1, sideways * spread));
		const turn = !blocked && this.turnTime > 0 ? 1 - Math.exp(-seconds * 1000 / this.turnTime) : 1;
		const scale = speed / Math.max(1, Math.hypot(forward, across));
		velocityX += ((forwardX * forward - forwardY * across) * scale - velocityX) * turn;
		velocityY += ((forwardY * forward + forwardX * across) * scale - velocityY) * turn;

		// Physics throws away a move into another mover, and a packed crowd of those locks solid. Taking out only the part
		// that would close the gap leaves the part that slides round it.
		const passes = this.solid ? CONTACT_PASSES : 0;
		for(let pass = 0; pass < passes; pass++) {
			for(const other of neighbors) {
				const dx = other.components.transform[TRANSFORM_X_INDEX] - x;
				const dy = other.components.transform[TRANSFORM_Y_INDEX] - y;
				const distance = Math.hypot(dx, dy);
				// Movers on the very same spot still need opposite ways off it.
				const towardX = distance > 0 ? dx / distance : Math.sign(other.entityId - entityId);
				const towardY = distance > 0 ? dy / distance : 0;
				const motion = this.motions.get(other.entityId);
				const leaving = motion ? Math.max(0, motion.velocityX * towardX + motion.velocityY * towardY) : 0;
				const touching = (width + other.components.transform[TRANSFORM_WIDTH_INDEX]) / 2 * SKIN;
				// Only half the gap, since the other mover may be taking the rest. Negative when overlapping, to back the two apart.
				const allowed = (distance - touching) / 2 / seconds + leaving;
				const excess = velocityX * towardX + velocityY * towardY - allowed;
				if(excess > 0) {
					velocityX -= towardX * excess;
					velocityY -= towardY * excess;
				}
			}
		}
		const limit = Math.min(1, speed / Math.max(1e-6, Math.hypot(velocityX, velocityY)));
		velocity[VELOCITY_X_INDEX] = velocityX * limit;
		velocity[VELOCITY_Y_INDEX] = velocityY * limit;
	}

	// For a mover that has got where it is going, in place of writing a velocity of 0: it stays put, unless it stands in
	// another, when it shuffles off it no faster than `speed`. Lets movers that overlap spread out round a shared target.
	settle(entityId: number, transform: Float32Array, velocity: Float32Array, speed: number, filter?: SpatialFilter): void {
		const { index, seconds } = this;
		let awayX = 0;
		let awayY = 0;
		if(index && seconds > 0) {
			const x = transform[TRANSFORM_X_INDEX];
			const y = transform[TRANSFORM_Y_INDEX];
			const width = transform[TRANSFORM_WIDTH_INDEX];
			for(const other of index.findNearby(x, y, MAX_NEIGHBORS, width / 2, each => each.entityId !== entityId && (!filter || filter(each)))) {
				const dx = x - other.components.transform[TRANSFORM_X_INDEX];
				const dy = y - other.components.transform[TRANSFORM_Y_INDEX];
				const distance = Math.hypot(dx, dy);
				const overlap = (width + other.components.transform[TRANSFORM_WIDTH_INDEX]) / 2 * (1 - SETTLED) - distance;
				if(overlap <= 0) {
					continue;
				}
				// Half each, since the other makes way too.
				awayX += (distance > 0 ? dx / distance : Math.sign(entityId - other.entityId)) * overlap / 2;
				awayY += (distance > 0 ? dy / distance : 0) * overlap / 2;
			}
		}
		const distance = Math.hypot(awayX, awayY);
		const scale = distance > 0 ? Math.min(speed, distance / seconds) / distance : 0;
		velocity[VELOCITY_X_INDEX] = awayX * scale;
		velocity[VELOCITY_Y_INDEX] = awayY * scale;
	}

	// How fast a mover is catching up with one ahead, as a share of its speed. Giving way to one that is keeping pace
	// slows a whole crowd down, but solid movers need the room, or they bunch up and lock.
	private closing(otherId: number, forwardX: number, forwardY: number, speed: number): number {
		const motion = this.solid ? undefined : this.motions.get(otherId);
		return motion ? Math.max(0, Math.min(1, 1 - (motion.velocityX * forwardX + motion.velocityY * forwardY) / speed)) : 1;
	}
}
