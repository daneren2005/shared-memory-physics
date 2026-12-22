import { createReadOnlyEntitySystemWorker } from '@daneren2005/shared-memory-ecs/worker';
import { flowFollowUpdate } from './flow-follow-update';

createReadOnlyEntitySystemWorker(self, flowFollowUpdate);
