import { createEntitySystemWorker } from '@daneren2005/shared-memory-ecs';
import { waterUpdate } from './water-update';

createEntitySystemWorker(self, waterUpdate);
