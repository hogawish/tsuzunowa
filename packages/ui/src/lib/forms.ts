import { pickBy } from 'lodash-es';

type FormWithMeta = { state: { fieldMeta: object } };

/**
 * The values that were edited in a form. The others are as old as the moment
 * the form was first touched, and saving them would take back what someone
 * else has changed since.
 */
export const editedValues = <T extends object>(
  form: FormWithMeta,
  values: T
): Partial<T> => {
  const meta = form.state.fieldMeta as Partial<
    Record<string, { isDirty: boolean }>
  >;
  return pickBy(values, (_, key) => meta[key]?.isDirty) as Partial<T>;
};
