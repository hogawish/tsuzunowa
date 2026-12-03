import { z } from 'zod/v4';

export const canvasPositionSchema = z.object({
  x: z.number().finite().min(0).max(100000),
  y: z.number().finite().min(0).max(100000),
});

export const canvasConnectionSchema = z
  .object({
    source: z.string().min(1),
    target: z.string().min(1),
    label: z.string().max(200),
  })
  .refine(
    (edge) => edge.source !== edge.target,
    'Choose two different records.'
  );

export const databaseCanvasSchema = z.object({
  positions: z.record(z.string(), canvasPositionSchema).optional(),
  connections: z.record(z.string(), canvasConnectionSchema).optional(),
});

export type CanvasPosition = z.infer<typeof canvasPositionSchema>;
export type CanvasConnection = z.infer<typeof canvasConnectionSchema>;
export type DatabaseCanvas = z.infer<typeof databaseCanvasSchema>;

export const canvasOperationSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('move'),
    recordId: z.string(),
    position: canvasPositionSchema,
  }),
  z.object({
    action: z.literal('connect'),
    id: z.string().min(1),
    connection: canvasConnectionSchema,
  }),
  z.object({ action: z.literal('disconnect'), id: z.string().min(1) }),
]);
export type CanvasOperation = z.infer<typeof canvasOperationSchema>;

// Change one card/edge only; concurrent edits to other keys are preserved.
export const applyCanvasOperation = (
  canvas: DatabaseCanvas | undefined,
  raw: CanvasOperation
): DatabaseCanvas => {
  const operation = canvasOperationSchema.parse(raw);
  const current = canvas ?? {};
  if (operation.action === 'move')
    return {
      ...current,
      positions: {
        ...current.positions,
        [operation.recordId]: operation.position,
      },
    };
  if (operation.action === 'connect')
    return {
      ...current,
      connections: {
        ...current.connections,
        [operation.id]: operation.connection,
      },
    };
  const connections = { ...current.connections };
  delete connections[operation.id];
  return { ...current, connections };
};
