import { createEntitySystemWorker } from '@daneren2005/shared-memory-ecs';
import { waterPhysicsUpdate } from './water-update';

createEntitySystemWorker(self, waterPhysicsUpdate);
