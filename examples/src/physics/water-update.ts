import { createPhysicsUpdate } from '@daneren2005/shared-memory-physics';
import type { Components } from '../world';

// Gravity never lets up, so a resting crate has to lose its speed into the floor or it builds up until it floats off.
export const waterPhysicsUpdate = createPhysicsUpdate<Components>({ stopVelocityOnContact: true });

export default waterPhysicsUpdate;
