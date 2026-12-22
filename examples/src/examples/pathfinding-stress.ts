import { DEFAULT_COLLIDE_CATEGORY, DEFAULT_PATH_SEARCH_ITERATION_BUDGET, PathStatus } from '@daneren2005/shared-memory-physics';
import type { Control } from '../controls';
import type { EntityStyle, Example, ExampleSystemsConfig } from '../example';
import type { Level } from '../level';
import ObstacleField from '../obstacle-field';
import { drawPath, drawTerrain, GATE_COLOR, obstacleStyle, repath, type Entity } from '../pathfinding-scene';
import Random from '../random';
import PathFollowSystem from '../systems/path-follow-system';
import ExamplePathfindingSystem from '../systems/pathfinding-system';
import { GATE_CATEGORY, MOVER_CATEGORY } from '../systems/pathfinding-update';
import { createTerrain } from '../systems/terrain';
import type { TerrainData } from '../systems/terrain';

const SEED = 0x9A7F;
const STRESS_WORLD: Level = { width: 2400, height: 1600 };
const CELL = 20;
const TILES_WIDE = STRESS_WORLD.width / CELL;
const TILES_HIGH = STRESS_WORLD.height / CELL;
const MOVER_SIZE = 8;
// Gives up on a goal it has not reached in this long - e.g. wedged by an obstacle dropped on top of it.
const TRIP_TIMEOUT_MS = 30_000;
const PATHS_DRAWN = 40;

const settings = {
	movers: 3000,
	obstacles: 300,
	churn: 2,
	// Three times the library default, so the worker spends most of each step searching instead of a fifth of it.
	budget: DEFAULT_PATH_SEARCH_ITERATION_BUDGET * 3,
	showPaths: true,
	search: { diagonal: true, smooth: true },
	follow: { speed: 120 },
};

interface Scene {
	pathfinding: ExamplePathfindingSystem
	terrain: TerrainData
	field: ObstacleField
	movers: Array<Entity>
	tripStarted: Float64Array
	time: number
	arrivals: number
	unreachable: number
	timeouts: number
	pending: number
	statsTime: number
	statsArrivals: number
}
let scene: Scene | undefined;

const openerStyle: EntityStyle = { color: 0x86EFAC, alpha: 0.9 };
const walkerStyle: EntityStyle = { color: 0x7DD3FC, alpha: 0.9 };
const waitingStyle: EntityStyle = { color: 0x64748B, alpha: 0.9 };
const gateStyle: EntityStyle = { color: GATE_COLOR, alpha: 0.6 };

export const pathfindingStress: Example = {
	id: 'pathfinding-stress',
	title: 'Pathfinding stress',
	description: 'Thousands of movers wandering between random goals across a field of walls, boxes, pillars and '
		+ 'doors, with roads that are quick to walk and mud that is slow. Each arrival picks a new goal, so the '
		+ 'pathfinding worker is never idle: it answers as many requests per run as its A* iteration budget allows and '
		+ 'leaves the rest pending (grey) for the next. Drag the search budget to trade worker time for how long '
		+ 'movers wait. Green movers can open doors (amber); blue ones path around them. Obstacle churn swaps obstacles out while everyone walks - each new one re-paths only the movers whose '
		+ 'remaining path it crosses, and any it lands on walk out of it. The stats panel shows each worker\'s cost.',
	backend: 'sweep',
	world: STRESS_WORLD,
	swarm: true,
	timing: true,

	systems({ world, forceMainThread, deltaBetweenRuns }: ExampleSystemsConfig) {
		const terrain = createTerrain(TILES_WIDE, TILES_HIGH, CELL);
		const pathfinding = new ExamplePathfindingSystem(world, {
			settings: settings.search,
			terrain,
			forceMainThread,
			deltaBetweenRuns,
			iterationBudget: settings.budget,
		});
		scene = {
			pathfinding,
			terrain,
			field: new ObstacleField(new Random(SEED), terrain),
			movers: [],
			tripStarted: new Float64Array(settings.movers),
			time: 0,
			arrivals: 0,
			unreachable: 0,
			timeouts: 0,
			pending: 0,
			statsTime: 0,
			statsArrivals: 0,
		};
		return [
			pathfinding,
			new PathFollowSystem(world, { settings: settings.follow, terrain, forceMainThread, deltaBetweenRuns }),
		];
	},

	controls(host): Array<Control> {
		return [
			{
				kind: 'slider',
				label: 'Movers',
				min: 500,
				max: 20000,
				step: 500,
				value: settings.movers,
				format: value => value.toLocaleString(),
				change(value) {
					settings.movers = value;
					host.restart();
				},
			},
			{
				kind: 'slider',
				label: 'Obstacles',
				min: 0,
				max: 800,
				step: 50,
				value: settings.obstacles,
				change(value) {
					settings.obstacles = value;
					host.restart();
				},
			},
			{
				kind: 'slider',
				label: 'Obstacle churn',
				min: 0,
				max: 20,
				value: settings.churn,
				format: value => `${value} / s`,
				change(value) {
					settings.churn = value;
				},
			},
			{
				kind: 'slider',
				label: 'Search budget',
				min: 4000,
				max: 200000,
				step: 4000,
				value: settings.budget,
				format: value => `${value.toLocaleString()} tiles / run`,
				change(value) {
					settings.budget = value;
					if(scene) {
						scene.pathfinding.iterationBudget = value;
					}
				},
			},
			{
				kind: 'slider',
				label: 'Speed',
				min: 40,
				max: 300,
				step: 10,
				value: settings.follow.speed,
				format: value => `${value} u/s`,
				change(value) {
					settings.follow.speed = value;
				},
			},
			{
				kind: 'toggle',
				label: 'Diagonal movement',
				value: settings.search.diagonal,
				note: 'Applies to each mover\'s next search; re-path everyone to see it at once.',
				change(value) {
					settings.search.diagonal = value;
				},
			},
			{
				kind: 'toggle',
				label: 'Smooth paths',
				value: settings.search.smooth,
				change(value) {
					settings.search.smooth = value;
				},
			},
			{
				kind: 'toggle',
				label: 'Show paths',
				value: settings.showPaths,
				note: `Draws the remaining path of the first ${PATHS_DRAWN} movers.`,
				change(value) {
					settings.showPaths = value;
				},
			},
			{
				kind: 'button',
				label: 'Re-path everyone',
				press() {
					scene?.movers.forEach(repath);
				},
			},
		];
	},

	create(runtime): void {
		const current = scene;
		if(!current) {
			return;
		}
		const { world } = runtime;
		current.field.fill(world, settings.obstacles);

		for(let i = 0; i < settings.movers; i++) {
			const spot = current.field.openSpot();
			const opener = i % 2 === 0;
			const mover = world.loadEntity({
				x: spot.x,
				y: spot.y,
				width: MOVER_SIZE,
				height: MOVER_SIZE,
				velocityX: 0,
				velocityY: 0,
				collideCategory: MOVER_CATEGORY,
				// Movers leave each other out of their mask so they stream past one another instead of jamming.
				collideMask: DEFAULT_COLLIDE_CATEGORY | (opener ? 0 : GATE_CATEGORY),
				navigate: true,
				interpolate: true,
			});
			current.movers.push(mover);
			newGoal(current, i);
		}
	},

	update(runtime, elapsedTime): void {
		const current = scene;
		if(!current) {
			return;
		}
		current.time += elapsedTime;

		let pending = 0;
		for(let i = 0; i < current.movers.length; i++) {
			const navigation = current.movers[i].components.navigation;
			if(!navigation) {
				continue;
			}
			if(!navigation.active) {
				current.arrivals++;
				newGoal(current, i);
			} else if(navigation.pending) {
				pending++;
			} else if(navigation.outcome === PathStatus.Unreachable) {
				current.unreachable++;
				newGoal(current, i);
			} else if(current.time - current.tripStarted[i] > TRIP_TIMEOUT_MS) {
				current.timeouts++;
				newGoal(current, i);
			}
		}
		current.pending = pending;

		current.field.churn(runtime.world, elapsedTime, settings.churn);
	},

	entityStyle(_runtime, entity): EntityStyle | undefined {
		const body = entity.components.body;
		if(!entity.components.velocity) {
			return scene?.field.gates.has(entity) ? gateStyle : obstacleStyle;
		}
		if(entity.components.navigation?.pending) {
			return waitingStyle;
		}
		return body && (body.collideMask & GATE_CATEGORY) === 0 ? openerStyle : walkerStyle;
	},

	drawUnder(_runtime, graphics): void {
		if(scene) {
			drawTerrain(graphics, scene.terrain);
		}
	},

	drawOver(_runtime, graphics): void {
		if(!scene || !settings.showPaths) {
			return;
		}
		for(let i = 0; i < PATHS_DRAWN && i < scene.movers.length; i++) {
			drawPath(graphics, scene.movers[i], false);
		}
	},

	stats(): Record<string, string> {
		const current = scene;
		if(!current) {
			return {};
		}
		const elapsed = current.time - current.statsTime;
		const rate = elapsed > 0 ? (current.arrivals - current.statsArrivals) * 1000 / elapsed : 0;
		current.statsTime = current.time;
		current.statsArrivals = current.arrivals;
		return {
			movers: current.movers.length.toLocaleString(),
			obstacles: current.field.obstacles.length.toLocaleString(),
			'paths pending': current.pending.toLocaleString(),
			'arrivals / s': Math.round(rate).toLocaleString(),
			'unreachable goals': current.unreachable.toLocaleString(),
			'timed out trips': current.timeouts.toLocaleString(),
		};
	},
};

function newGoal(current: Scene, index: number): void {
	const goal = current.field.openSpot();
	current.movers[index].components.navigation?.navigateTo(goal.x, goal.y);
	current.tripStarted[index] = current.time;
}

export default pathfindingStress;
