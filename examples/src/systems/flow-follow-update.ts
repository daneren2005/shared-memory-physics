import {
	BODY_MASK_INDEX,
	CrowdSteering,
	FlowField,
	FollowStep,
	TRANSFORM_WIDTH_INDEX,
	TRANSFORM_X_INDEX,
	TRANSFORM_Y_INDEX,
	VELOCITY_X_INDEX,
	VELOCITY_Y_INDEX,
} from '@daneren2005/shared-memory-physics';
import type { FlowFieldData, Point } from '@daneren2005/shared-memory-physics';
import type { EntityUpdateComponents, EntityUpdateFunction, EntityWorkerSystemWorld } from '@daneren2005/shared-memory-ecs';
import type { Components } from '../world';
import { beginCrowd } from './path-follow-update';
import type { FollowSettings } from './path-follow-update';
import { GATE_CATEGORY } from './pathfinding-update';
import { terrainSpeedAt } from './terrain';
import type { TerrainData } from './terrain';

export type FlowFollowComponents = {
	transform: Float32Array
	velocity: Float32Array
	body: Uint32Array
} & EntityUpdateComponents<Components>;

export interface FlowFollowInitData {
	terrain: TerrainData
	// For movers that open doors, and for those that have to go round them.
	opener: FlowFieldData
	walker: FlowFieldData
}

export interface FlowFollowWorld extends EntityWorkerSystemWorld {
	follow?: FollowSettings
	terrain?: TerrainData
	opener?: FlowField
	walker?: FlowField
	crowd?: CrowdSteering
}

const target: Point = { x: 0, y: 0 };

// The flow field's answer to pathFollowUpdate: the way is looked up from where the mover stands, so it keeps no path.
export const flowFollowUpdate: EntityUpdateFunction<Components, FlowFollowComponents, FlowFollowWorld, FlowFollowInitData> = (world, entityId, components) => {
	const { transform, velocity, body } = components;
	const field = body[BODY_MASK_INDEX] & GATE_CATEGORY ? world.walker : world.opener;
	if(!field || !world.terrain) {
		return;
	}
	const x = transform[TRANSFORM_X_INDEX];
	const y = transform[TRANSFORM_Y_INDEX];
	const maxSpeed = (world.follow?.speed ?? 0) * terrainSpeedAt(world.terrain, x, y);
	const stepDistance = maxSpeed * world.elapsedTime / 1000;

	const step = field.follow(x, y, stepDistance, target, transform[TRANSFORM_WIDTH_INDEX]);
	const dx = target.x - x;
	const dy = target.y - y;
	const distance = Math.hypot(dx, dy);
	if(step === FollowStep.Waiting || step === FollowStep.Stuck || distance === 0) {
		velocity[VELOCITY_X_INDEX] = 0;
		velocity[VELOCITY_Y_INDEX] = 0;
		return;
	}
	const speed = stepDistance > distance ? distance * 1000 / world.elapsedTime : maxSpeed;
	const wantedX = dx / distance * speed;
	const wantedY = dy / distance * speed;
	if(world.follow?.crowd && world.crowd) {
		world.crowd.steer(entityId, transform, velocity, wantedX, wantedY);
		return;
	}
	velocity[VELOCITY_X_INDEX] = wantedX;
	velocity[VELOCITY_Y_INDEX] = wantedY;
};

flowFollowUpdate.init = (_world, data) => data && ({
	terrain: data.terrain,
	opener: new FlowField(data.opener),
	walker: new FlowField(data.walker),
	crowd: new CrowdSteering(),
});
flowFollowUpdate.preRun = (world, entities) => beginCrowd(world, entities);
