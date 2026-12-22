import type {
	ComponentMap,
	EntityQueryChangedFunction,
	EntityQueryComponents,
	EntityUpdateComponents,
	EntityWorkerSystemCallbacks,
	EntityWorkerSystemWorld,
	WorkerSystemRunFunction,
} from '@daneren2005/shared-memory-ecs';
import FlowCrowding from './flow-crowding';
import FlowField, { type FlowFieldData } from './flow-field';
import FlowFieldSearch from './flow-field-search';
import type NavGrid from './nav-grid';
import type { Rect } from './nav-grid';
import {
	applyPathBlockerChanges,
	applyPathGateChanges,
	blockingRects,
	createNavigationState,
	navigationGridFor,
	type NavigationState,
} from './navigation-state';
import { PATH_BLOCKERS_QUERY, PATH_GATES_QUERY } from './path-blockers';

// The movers whose crowding slows tiles down; see FlowFieldSystemConfig.crowd.
export const FLOW_CROWD_QUERY = 'flowCrowd';

export interface FlowCrowdSettings {
	// How much a tile costs extra per tile's worth of movers on it. 0 ignores the crowd.
	cost: number
	// Milliseconds between looks at the crowd, each of which redoes every field if any tile's cost changed.
	interval: number
}

export interface FlowFieldInitData {
	fields: ReadonlyArray<FlowFieldData>
}

export interface FlowFieldState {
	search: FlowFieldSearch
	crowding: FlowCrowding
	crowdAge: number
	crowdUsed: boolean
	// What each field was last worked out from, so a run with nothing new does nothing.
	fields: Array<{ field: FlowField, requestId: number, grid?: NavGrid, gridVersion: number }>
}

export interface FlowFieldWorld extends EntityWorkerSystemWorld {
	navigation: NavigationState
	flow: FlowFieldState
	// Per run, from FlowFieldSystem's own `crowdSettings`.
	flowCrowd?: FlowCrowdSettings
}

export interface FlowFieldUpdateOptions<C extends ComponentMap, W extends FlowFieldWorld, D extends FlowFieldInitData> {
	// Collide categories that stop only movers whose mask takes them in; see FlowFieldOptions.collideMask.
	gateCategories?: number
	// The same hooks createPathfindingUpdate takes. Terrain set through setNavigationTerrainSpeed refreshes the fields.
	init?: (navigation: NavigationState, data: D | undefined, queries: EntityQueryComponents<C>) => Partial<W> | void
	queryChanged?: EntityQueryChangedFunction<C, W>
	preRun?: (world: W, queries: EntityQueryComponents<C>, callbacks: EntityWorkerSystemCallbacks<C>) => void
}

export type FlowFieldUpdateFunction<C extends ComponentMap, W extends FlowFieldWorld, D extends FlowFieldInitData>
	= WorkerSystemRunFunction<C, W, D> & { flowField: { gateCategories: number } };

// Builds the update both backends run: the worker file hands it to createSystemWorker (or createReadOnlySystemWorker)
// and FlowFieldSystem takes the same function as its `updateFunction`.
export function createFlowFieldUpdate<
	C extends ComponentMap = ComponentMap,
	W extends FlowFieldWorld = FlowFieldWorld,
	D extends FlowFieldInitData = FlowFieldInitData,
>(options: FlowFieldUpdateOptions<C, W, D> = {}): FlowFieldUpdateFunction<C, W, D> {
	const gateCategories = options.gateCategories ?? 0;

	const update: WorkerSystemRunFunction<C, W, D> = (world, queries, callbacks) => {
		options.preRun?.(world, queries, callbacks);
		const crowdChanged = updateCrowding(world, queries[FLOW_CROWD_QUERY]);
		const { flow, navigation } = world;
		for(const entry of flow.fields) {
			const { field } = entry;
			const requestId = field.requestId;
			if(requestId === 0) {
				continue;
			}
			const grid = navigationGridFor(navigation, field.data.collideMask);
			if(!crowdChanged && requestId === entry.requestId && grid === entry.grid && grid.version === entry.gridVersion) {
				continue;
			}
			flow.search.fill(grid, field, {
				goal: aroundBlockers(field.goal, blockingRects(navigation, field.data.collideMask)),
				multipliers: flow.crowdUsed ? flow.crowding.multipliers : undefined,
			});
			field.settle(requestId);
			entry.requestId = requestId;
			entry.grid = grid;
			entry.gridVersion = grid.version;
		}
	};

	update.init = (_world, data, queries) => {
		const fields = (data?.fields ?? []).map(fieldData => new FlowField(fieldData));
		const directions = fields[0]?.directions;
		const navigation = createNavigationState(directions?.width ?? 1, directions?.height ?? 1, directions?.cellSize ?? 1, gateCategories);
		applyPathBlockerChanges(navigation, { added: queries[PATH_BLOCKERS_QUERY] ?? [], removed: [] });
		applyPathGateChanges(navigation, { added: queries[PATH_GATES_QUERY] ?? [], removed: [] });
		const flow: FlowFieldState = {
			search: new FlowFieldSearch(),
			crowding: new FlowCrowding(),
			crowdAge: Infinity,
			crowdUsed: false,
			fields: fields.map(field => ({ field, requestId: 0, gridVersion: -1 })),
		};
		const extension = options.init?.(navigation, data, queries);
		// Cast because a W could in theory narrow these; the update always builds the base types.
		return { ...extension, navigation, flow } as Partial<W>;
	};

	update.queryChanged = (world, queryName, delta, callbacks) => {
		if(queryName === PATH_BLOCKERS_QUERY) {
			applyPathBlockerChanges(world.navigation, delta);
		} else if(queryName === PATH_GATES_QUERY) {
			applyPathGateChanges(world.navigation, delta);
		}
		options.queryChanged?.(world, queryName, delta, callbacks);
	};

	return Object.assign(update, { flowField: { gateCategories } });
}

export const flowFieldUpdate = /* @__PURE__ */ createFlowFieldUpdate();

// Whether the fields have to be redone for it.
function updateCrowding(world: FlowFieldWorld, movers: ReadonlyArray<{ components: EntityUpdateComponents }> | undefined): boolean {
	const { flow, navigation, flowCrowd } = world;
	if(!movers || !flowCrowd || flowCrowd.cost <= 0) {
		const wasUsed = flow.crowdUsed;
		flow.crowdUsed = false;
		return wasUsed;
	}
	flow.crowdAge += world.elapsedTime;
	if(flow.crowdUsed && flow.crowdAge < flowCrowd.interval) {
		return false;
	}
	flow.crowdAge = 0;
	flow.crowdUsed = true;
	return flow.crowding.measure(navigation.grid, movers, flowCrowd.cost);
}

// A goal inside a blocker becomes the whole blocker, so movers gather on every side of it and not only the nearest.
function aroundBlockers(goal: Rect, blockers: ReadonlyArray<Rect>): Rect {
	return blockers
		.filter(rect => rect.minX <= goal.minX && rect.minY <= goal.minY && rect.maxX >= goal.maxX && rect.maxY >= goal.maxY)
		.reduce((area, rect) => ({
			minX: Math.min(area.minX, rect.minX),
			minY: Math.min(area.minY, rect.minY),
			maxX: Math.max(area.maxX, rect.maxX),
			maxY: Math.max(area.maxY, rect.maxY),
		}), goal);
}
