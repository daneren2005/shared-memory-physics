import { WorkerSystem } from '@daneren2005/shared-memory-ecs';
import type { BaseEntity, BaseWorld, ComponentDefinitionMap, ComponentMap, EntityWorkerSystemQuery, SystemConfig } from '@daneren2005/shared-memory-ecs';
import { DEFAULT_PHYSICS_STEP_MS } from '../constants';
import type FlowField from './flow-field';
import {
	createFlowFieldUpdate,
	FLOW_CROWD_QUERY,
	type FlowCrowdSettings,
	type FlowFieldInitData,
	type FlowFieldUpdateFunction,
	type FlowFieldWorld,
} from './flow-field-update';
import { pathBlockerQueries, type PathBlockerComponents } from './path-blockers';

const DEFAULT_CROWD_COST = 12;
const DEFAULT_CROWD_INTERVAL_MS = 500;

export interface FlowFieldSystemConfig<
	C extends ComponentMap & PathBlockerComponents,
	W extends FlowFieldWorld,
	D extends FlowFieldInitData,
> extends Partial<SystemConfig> {
	// All the same size: one per goal, and per footprint or collide mask that needs its own way there. A function is
	// asked again on every load, for a game whose map changes size.
	fields: ReadonlyArray<FlowField> | (() => ReadonlyArray<FlowField>)
	// Extra data for the update's `init` hook.
	getInitData?: () => Omit<D, 'fields'>
	// Worker entry point, written out in the game's own source so bundlers see it. Left off, fields are worked out
	// in-process on the main thread instead.
	getWorker?: () => Worker
	forceMainThread?: boolean
	// Built with createFlowFieldUpdate; the worker file must hand createSystemWorker the same function.
	updateFunction?: FlowFieldUpdateFunction<C, W, D>
	// Narrows what counts as a blocker or gate, as for PathfindingSystem.
	blockers?: {
		not?: Array<keyof C>
		filter?: (entity: BaseEntity<C>) => boolean
	}
	queries?: { [key: string]: EntityWorkerSystemQuery<C> }
	// The movers that get in each other's way: tiles packed with them cost more, so the rest of a crowd takes other ways
	// round. Needs `transform`. Left off, everyone is sent the way that is quickest with nobody on it.
	crowd?: EntityWorkerSystemQuery<C>
	crowdSettings?: Partial<FlowCrowdSettings>
}

// Keeps flow fields up to date with their goals, the blockers and the terrain. Each run redoes every field something
// changed for, however many movers follow it, and does nothing when nothing did.
export default class FlowFieldSystem<
	C extends ComponentMap & PathBlockerComponents,
	W extends FlowFieldWorld = FlowFieldWorld,
	D extends FlowFieldInitData = FlowFieldInitData,
> extends WorkerSystem<C, W, D> {
	private readonly readFields: () => ReadonlyArray<FlowField>;
	// Sent with every run, so a change takes effect on the next one.
	crowdSettings: FlowCrowdSettings;

	constructor(world: BaseWorld<ComponentDefinitionMap, C>, options: FlowFieldSystemConfig<C, W, D>) {
		const { fields } = options;
		const readFields = () => checkFields(typeof fields === 'function' ? fields() : fields);
		readFields();
		const updateFunction = options.updateFunction ?? createFlowFieldUpdate<C, W, D>();
		super(world, {
			name: options.name ?? 'FlowFieldSystem',
			deltaBetweenRuns: options.deltaBetweenRuns ?? DEFAULT_PHYSICS_STEP_MS,
			firstRun: options.firstRun,
			reads: options.reads,
			writes: options.writes,
			exclusive: options.exclusive,
			queries: {
				...pathBlockerQueries<C>({ ...options.blockers, gateCategories: updateFunction.flowField.gateCategories }),
				...options.queries,
				...(options.crowd ? { [FLOW_CROWD_QUERY]: options.crowd } : {}),
			},
			updateFunction,
			// Cast because spreading an Omit does not add back up to D.
			getInitData: () => ({ ...options.getInitData?.(), fields: readFields().map(field => field.data) }) as unknown as D,
			forceMainThread: options.forceMainThread ?? !options.getWorker,
			getWorker: options.getWorker ?? (() => {
				throw new Error('FlowFieldSystem cannot start a worker: no getWorker was supplied');
			}),
		});
		this.readFields = readFields;
		this.crowdSettings = { cost: DEFAULT_CROWD_COST, interval: DEFAULT_CROWD_INTERVAL_MS, ...options.crowdSettings };
	}

	get fields(): ReadonlyArray<FlowField> {
		return this.readFields();
	}

	// A subclass overriding this must call super.addDataToWorld(world), or crowding is ignored.
	addDataToWorld(world: W): void {
		world.flowCrowd = this.crowdSettings;
	}

	private loaded = false;

	// As in PathfindingSystem: the update's `init` hook only runs on a load, which a world that is just init()ed never does.
	async init(): Promise<void> {
		await super.init();
		if(!this.loaded) {
			await this.finishLoading();
		}
	}

	finishLoading(): Promise<void> {
		this.loaded = true;
		return super.finishLoading();
	}
}

function checkFields(fields: ReadonlyArray<FlowField>): ReadonlyArray<FlowField> {
	const [first] = fields;
	if(!first) {
		throw new Error('FlowFieldSystem needs at least one field');
	}
	const { width, height, cellSize } = first.directions;
	if(fields.some(({ directions }) => directions.width !== width || directions.height !== height || directions.cellSize !== cellSize)) {
		throw new Error('FlowFieldSystem needs all its fields to be the same size');
	}
	return fields;
}
