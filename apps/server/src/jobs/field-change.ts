import type { JobHandler } from '@colanode/server/jobs';
import {
  runFieldChange,
  type FieldChangeJob,
} from '@colanode/server/lib/field-changes';

declare module '@colanode/server/jobs' {
  interface JobMap {
    'field.change': { input: FieldChangeJob };
  }
}

export const fieldChangeHandler: JobHandler<FieldChangeJob> = runFieldChange;
