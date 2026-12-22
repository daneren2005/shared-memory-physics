import { createReadOnlySystemWorker } from '@daneren2005/shared-memory-ecs/worker';
import { exampleFlowFieldUpdate } from './flow-field-update';

createReadOnlySystemWorker(self, exampleFlowFieldUpdate);
