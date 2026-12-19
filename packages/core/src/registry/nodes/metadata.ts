import { z } from 'zod/v4';

/**
 * Properties a node carries that the application itself never reads. A node
 * brought in from somewhere else has to be able to say where it came from,
 * and one brought in with a reservation has to be able to say which; neither
 * belongs to any single node type, and neither should have to become a named
 * field of every schema that wants it.
 *
 * Nothing renders these. Every part of the interface reads the attributes it
 * knows by name, so a property here stays out of the way until something
 * asks for it.
 *
 * They are attributes, so they travel with the node to every client and are
 * readable by anyone who can read the node. Secrets do not go here.
 */
export const NODE_METADATA_KEYS = 64;
export const NODE_METADATA_KEY_LENGTH = 64;
export const NODE_METADATA_VALUE_LENGTH = 1024;

/**
 * A record, so that the document layer merges it one property at a time:
 * two writers touching different properties of the same node do not undo
 * each other. The limits keep that cheap — these attributes are held in
 * memory and sent to every client on every change, so there is room here
 * for where a node came from and none for what it contains.
 */
export const nodeMetadataSchema = z
  .record(
    z.string().min(1).max(NODE_METADATA_KEY_LENGTH),
    z.string().max(NODE_METADATA_VALUE_LENGTH)
  )
  .refine(
    (metadata) => Object.keys(metadata).length <= NODE_METADATA_KEYS,
    'A node carries at most ' + NODE_METADATA_KEYS + ' metadata properties.'
  );

export type NodeMetadata = z.infer<typeof nodeMetadataSchema>;
