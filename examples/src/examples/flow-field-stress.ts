import {
	DEFAULT_COLLIDE_CATEGORY,
	DEFAULT_PATH_SEARCH_ITERATION_BUDGET,
	FlowField,
	FlowFieldSystem,
	FollowStep,
	PathStatus,
	snapEntity,
} from '@daneren2005/shared-memory-physics';
import type { Control } from '../controls';
import type { EntityStyle, Example, ExampleSystemsConfig } from '../example';
import type { Level } from '../level';
import ObstacleField from '../obstacle-field';
import { drawTerrain, GATE_COLOR, obstacleStyle, type Entity } from '../pathfinding-scene';
import Random from '../random';
import { exampleFlowFieldUpdate } from '../systems/flow-field-update';
import type { ExampleFlowFieldInitData, ExampleFlowFieldWorld } from '../systems/flow-field-update';
import FlowFollowSystem from '../systems/flow-follow-system';
import PathFollowSystem from '../systems/path-follow-system';
import ExamplePathfindingSystem from '../systems/pathfinding-system';
import { GATE_CATEGORY, MOVER_CATEGORY } from '../systems/pathfinding-update';
import { createTerrain } from '../systems/terrain';
import type { TerrainData } from '../systems/terrain';
import type { Components } from '../world';

const SEED = 0x9A7F;
const STRESS_WORLD: Level = { width: 2400, height: 1600 };
const CELL = 20;
const TILES_WIDE = STRESS_WORLD.width / CELL;
const TILES_HIGH = STRESS_WORLD.height / CELL;
// The same share of a tile as a unit in an RTS.
const MOVER_SIZE = 12;
const OBSTACLE_GAP_TILES = 3;
const GOAL_RADIUS = 60;
const GOAL_COLOR = 0xF472B6;
// Every other tile, or the arrows cost more to draw than the movers.
const ARROW_SPACING_TILES = 2;

type Mode = 'flow' | 'astar';

const settings = {
	mode: 'flow' as Mode,
	movers: 5000,
	obstacles: 120,
	churn: 2,
	budget: DEFAULT_PATH_SEARCH_ITERATION_BUDGET * 3,
	showField: false,
	search: { diagonal: true, smooth: true },
	follow: { speed: 60, crowd: { spread: 2, solid: true } },
	crowdCost: 12,
};

interface Scene {
	mode: Mode
	// Movers that open doors, and those that go round them.
	opener: FlowField
	walker: FlowField
	pathfinding?: ExamplePathfindingSystem
	flowField?: FlowFieldSystem<Components, ExampleFlowFieldWorld, ExampleFlowFieldInitData>
	terrain: TerrainData
	field: ObstacleField
	movers: Array<Entity>
	goal: { x: number, y: number }
	// Which movers are still without a way to the goal since it last moved.
	unanswered: Uint8Array
	unansweredCount: number
	goalTime: number
	rerouteTime: number | undefined
	time: number
	arrivals: number
	statsTime: number
	statsArrivals: number
}
let scene: Scene | undefined;
const followed = { x: 0, y: 0 };

const openerStyle: EntityStyle = { color: 0x86EFAC, alpha: 0.9 };
const walkerStyle: EntityStyle = { color: 0x7DD3FC, alpha: 0.9 };
const waitingStyle: EntityStyle = { color: 0x64748B, alpha: 0.9 };
const gateStyle: EntityStyle = { color: GATE_COLOR, alpha: 0.6 };

export const flowFieldStress: Example = {
	id: 'flow-field-stress',
	title: 'Flow field stress',
	description: 'Thousands of movers all after the same goal, which is what a flow field is for: one search from the '
		+ 'goal gives every tile its way there, however many movers read it. Click to move the goal, then switch the '
		+ 'route finding to A* and click again - there each mover needs a search of its own, and waits (grey) for its '
		+ 'turn. Movers are solid and steer around each other, so a crowd widens instead of filing down '
		+ 'one line. Blue movers go round doors (amber) and green ones open them, so there are two fields. Movers that '
		+ 'arrive start again somewhere else.',
	backend: 'sweep',
	world: STRESS_WORLD,
	swarm: true,
	timing: true,

	systems({ world, forceMainThread, deltaBetweenRuns }: ExampleSystemsConfig) {
		const { mode } = settings;
		const random = new Random(SEED);
		const terrain = createTerrain(TILES_WIDE, TILES_HIGH, CELL);
		const size = { tilesWide: TILES_WIDE, tilesHigh: TILES_HIGH, cellSize: CELL };
		const opener = FlowField.create(size);
		const walker = FlowField.create({ ...size, collideMask: GATE_CATEGORY });
		scene = {
			mode,
			opener,
			walker,
			terrain,
			field: new ObstacleField(random, terrain, OBSTACLE_GAP_TILES),
			movers: [],
			goal: { x: 0, y: 0 },
			unanswered: new Uint8Array(settings.movers),
			unansweredCount: 0,
			goalTime: 0,
			rerouteTime: undefined,
			time: 0,
			arrivals: 0,
			statsTime: 0,
			statsArrivals: 0,
		};

		if(mode === 'astar') {
			scene.pathfinding = new ExamplePathfindingSystem(world, {
				settings: settings.search,
				terrain,
				forceMainThread,
				deltaBetweenRuns,
				iterationBudget: settings.budget,
			});
			return [
				scene.pathfinding,
				new PathFollowSystem(world, { settings: settings.follow, terrain, forceMainThread, deltaBetweenRuns }),
			];
		}
		const flowField = new FlowFieldSystem(world, {
			fields: [opener, walker],
			crowd: { required: ['transform', 'velocity'] },
			crowdSettings: { cost: settings.crowdCost },
			updateFunction: exampleFlowFieldUpdate,
			getInitData: () => ({ terrain }),
			getWorker: () => new Worker(new URL('../systems/flow-field.worker.ts', import.meta.url), { type: 'module' }),
			forceMainThread,
			deltaBetweenRuns,
		});
		scene.flowField = flowField;
		return [
			flowField,
			new FlowFollowSystem(world, { settings: settings.follow, terrain, opener, walker, forceMainThread, deltaBetweenRuns }),
		];
	},

	controls(host): Array<Control> {
		return [
			{
				kind: 'select',
				label: 'Route finding',
				options: [{ value: 'flow', label: 'Flow field' }, { value: 'astar', label: 'A* per mover' }],
				value: settings.mode,
				change(value) {
					settings.mode = value === 'astar' ? 'astar' : 'flow';
					host.restart();
				},
			},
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
				label: 'A* search budget',
				min: 4000,
				max: 200000,
				step: 4000,
				value: settings.budget,
				format: value => `${value.toLocaleString()} tiles / run`,
				change(value) {
					settings.budget = value;
					if(scene?.pathfinding) {
						scene.pathfinding.iterationBudget = value;
					}
				},
			},
			{
				kind: 'slider',
				label: 'Speed',
				min: 20,
				max: 200,
				step: 10,
				value: settings.follow.speed,
				format: value => `${value} u/s`,
				change(value) {
					settings.follow.speed = value;
				},
			},
			{
				kind: 'toggle',
				label: 'Solid movers',
				value: settings.follow.crowd.solid,
				note: 'Movers block each other like units in a game, rather than walking through one another.',
				change(value) {
					settings.follow.crowd.solid = value;
					host.restart();
				},
			},
			{
				kind: 'slider',
				label: 'Spread',
				min: 0,
				max: 3,
				step: 0.25,
				value: settings.follow.crowd.spread,
				format: value => value === 0 ? 'off' : `${value}`,
				change(value) {
					settings.follow.crowd.spread = value;
				},
			},
			{
				kind: 'slider',
				label: 'Avoid crowds',
				min: 0,
				max: 20,
				value: settings.crowdCost,
				format: value => value === 0 ? 'off' : `${value}`,
				change(value) {
					settings.crowdCost = value;
					if(scene?.flowField) {
						scene.flowField.crowdSettings.cost = value;
					}
				},
			},
			{
				kind: 'toggle',
				label: 'Show flow field',
				value: settings.showField,
				note: 'The way blue movers are sent from every other tile.',
				change(value) {
					settings.showField = value;
				},
			},
			{
				kind: 'button',
				label: 'Move goal somewhere random',
				press() {
					if(scene) {
						setGoal(scene, scene.field.openSpot());
					}
				},
			},
		];
	},

	create({ world }): void {
		const current = scene;
		if(!current) {
			return;
		}
		current.field.fill(world, settings.obstacles);
		for(let i = 0; i < settings.movers; i++) {
			const spot = current.field.openSpot();
			current.movers.push(world.loadEntity({
				x: spot.x,
				y: spot.y,
				radius: MOVER_SIZE / 2,
				velocityX: 0,
				velocityY: 0,
				collideCategory: MOVER_CATEGORY,
				collideMask: DEFAULT_COLLIDE_CATEGORY | (settings.follow.crowd.solid ? MOVER_CATEGORY : 0) | (i % 2 === 0 ? 0 : GATE_CATEGORY),
				interpolate: true,
				...(current.mode === 'astar' ? { navigate: true } : {}),
			}));
		}
		setGoal(current, current.field.openSpot());
	},

	update({ world }, elapsedTime): void {
		const current = scene;
		if(!current) {
			return;
		}
		current.time += elapsedTime;

		for(let i = 0; i < current.movers.length; i++) {
			const mover = current.movers[i];
			const transform = mover.components.transform;
			if(!transform) {
				continue;
			}
			if(current.unanswered[i] && !isWaiting(current, mover)) {
				current.unanswered[i] = 0;
				current.unansweredCount--;
				if(current.unansweredCount === 0) {
					current.rerouteTime = current.time - current.goalTime;
				}
			}
			if(hasArrived(current, mover, transform)) {
				current.arrivals++;
				const spot = current.field.openSpot();
				transform.x = spot.x;
				transform.y = spot.y;
				snapEntity(mover);
				world.updateSpatialEntity(mover);
				mover.components.navigation?.navigateTo(current.goal.x, current.goal.y);
			}
		}
		current.field.churn(world, elapsedTime, settings.churn);
	},

	pointerDown(_runtime, x, y): void {
		if(scene) {
			setGoal(scene, { x, y });
		}
	},

	entityStyle(_runtime, entity): EntityStyle | undefined {
		if(!entity.components.velocity) {
			return scene?.field.gates.has(entity) ? gateStyle : obstacleStyle;
		}
		if(scene && isWaiting(scene, entity)) {
			return waitingStyle;
		}
		return opensDoors(entity) ? openerStyle : walkerStyle;
	},

	drawUnder(_runtime, graphics): void {
		if(!scene) {
			return;
		}
		drawTerrain(graphics, scene.terrain);
		if(!settings.showField || scene.mode !== 'flow') {
			return;
		}
		graphics.lineStyle(2, GOAL_COLOR, 0.6);
		const target = { x: 0, y: 0 };
		for(let tileY = 0; tileY < TILES_HIGH; tileY += ARROW_SPACING_TILES) {
			for(let tileX = 0; tileX < TILES_WIDE; tileX += ARROW_SPACING_TILES) {
				const x = (tileX + 0.5) * CELL;
				const y = (tileY + 0.5) * CELL;
				if(scene.walker.follow(x, y, 0, target) === FollowStep.Waypoint) {
					const length = Math.hypot(target.x - x, target.y - y) / CELL;
					graphics.lineBetween(x, y, x + (target.x - x) / length, y + (target.y - y) / length);
					graphics.fillStyle(GOAL_COLOR, 0.8);
					graphics.fillCircle(x, y, 3);
				}
			}
		}
	},

	drawOver(_runtime, graphics): void {
		if(scene) {
			graphics.lineStyle(4, GOAL_COLOR, 1);
			graphics.strokeCircle(scene.goal.x, scene.goal.y, GOAL_RADIUS);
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
			'waiting for a way': current.movers.filter(mover => isWaiting(current, mover)).length.toLocaleString(),
			'all re-routed in': current.rerouteTime === undefined ? `${current.unansweredCount.toLocaleString()} left` : `${Math.round(current.rerouteTime).toLocaleString()} ms`,
			'arrivals / s': Math.round(rate).toLocaleString(),
		};
	},
};

function opensDoors(entity: Entity): boolean {
	return ((entity.components.body?.collideMask ?? 0) & GATE_CATEGORY) === 0;
}

// Within reach of the goal, or as near as it can get to one that is inside an obstacle.
function hasArrived(current: Scene, mover: Entity, { x, y }: { x: number, y: number }): boolean {
	if(Math.hypot(x - current.goal.x, y - current.goal.y) < GOAL_RADIUS) {
		return true;
	}
	if(isWaiting(current, mover)) {
		return false;
	}
	if(current.mode === 'astar') {
		const navigation = mover.components.navigation;
		return navigation?.outcome === PathStatus.Unreachable && navigation.waypointIndex >= navigation.waypoints.length;
	}
	return (opensDoors(mover) ? current.opener : current.walker).follow(x, y, 0, followed) === FollowStep.Stuck;
}

function isWaiting(current: Scene, mover: Entity): boolean {
	if(current.mode === 'astar') {
		return mover.components.navigation?.pending ?? false;
	}
	return (opensDoors(mover) ? current.opener : current.walker).pending;
}

function setGoal(current: Scene, goal: { x: number, y: number }): void {
	current.goal = goal;
	current.goalTime = current.time;
	current.rerouteTime = undefined;
	current.unanswered.fill(1);
	current.unansweredCount = current.movers.length;
	if(current.mode === 'flow') {
		current.opener.setGoal(goal.x, goal.y);
		current.walker.setGoal(goal.x, goal.y);
	} else {
		current.movers.forEach(mover => mover.components.navigation?.navigateTo(goal.x, goal.y));
	}
}

export default flowFieldStress;
