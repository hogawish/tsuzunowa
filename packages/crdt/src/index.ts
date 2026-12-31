/* eslint-disable @typescript-eslint/no-explicit-any */
import { diffChars } from 'diff';
import { fromUint8Array, toUint8Array } from 'js-base64';
import { isEqual } from 'lodash-es';
import * as Y from 'yjs';
import { z } from 'zod/v4';

import {
  blockLeafSchema,
  blockSchema,
  databaseViewSortAttributesSchema,
  richTextContentSchema,
  getIdType,
  IdType,
  ZOD_TEXT_DESCRIPTION,
} from '@colanode/core';

import { writeLeaves } from './block-text';
import {
  canCheckpointBody,
  prepareBlockText,
  readBody,
  removeBlock,
  writtenByOthers,
} from './blocks';
import { isContainer, makeContainer } from './containers';
import { applyOlderEdit, type EditResult } from './older-edits';

export { holdsBlockText } from './older-edits';

export { mergeText, movePosition } from './merge-text';

export const encodeState = (state: Uint8Array) => {
  return fromUint8Array(state);
};

export const decodeState = (state: string) => {
  return toUint8Array(state);
};

export const mergeUpdates = (updates: Uint8Array[]) => {
  return Y.mergeUpdates(updates);
};

const ORIGIN = 'this';

const objectIdTypes = new Set(Object.values(IdType));
const knownDeletedKeys = new Set([
  'type',
  'id',
  'name',
  'parentId',
  'index',
  'avatar',
  'locked',
  'attrs',
  'metadata',
  'publicationId',
  'coverFileId',
  'content',
  'blocks',
  'removed',
  'databaseId',
  'fields',
  'options',
  'nameField',
  'previous',
]);

const canCheckpointKeys = (doc: Y.Doc): boolean => {
  for (const structs of doc.store.clients.values()) {
    for (const struct of structs) {
      if (!(struct instanceof Y.Item) || !struct.deleted || !struct.parentSub) {
        continue;
      }
      // GC can remove the value of a map item while retaining its key.
      const key = struct.parentSub;
      if (struct.parent instanceof Y.Map && struct.parent.has(key)) continue;
      if (knownDeletedKeys.has(key)) continue;
      if (
        /^[0-9a-hjkmnp-tv-z]{26}[a-z]{2}$/.test(key) &&
        objectIdTypes.has(getIdType(key))
      )
        continue;
      return false;
    }
  }
  return true;
};

// Each gets a new id from the one person who makes it. Undoing that takes a
// block away, and sorts apply in the order in which they were made.
const MADE_BY_ONE = new Set<unknown>([
  blockSchema,
  databaseViewSortAttributesSchema,
]);

export class YDoc {
  private readonly doc: Y.Doc;
  private readonly undoManager: Y.UndoManager;
  /** Whether what is being written is a body, whose blocks hold texts. */
  private isBody = false;

  /** Re-encode complete state with GC enabled, preserving the original CRDT IDs. */
  public static createSyncCheckpoint(
    updates: Uint8Array[],
    acceptsObject?: (object: unknown) => boolean,
    bodyId?: string
  ): Uint8Array | null {
    if (!updates.length) return null;
    const checkpoint = new YDoc(null, bodyId);
    try {
      for (const update of updates) checkpoint.applyUpdate(update);
      // Yjs would also serialize pending data, which has not undergone GC.
      if (
        checkpoint.doc.store.pendingStructs ||
        checkpoint.doc.store.pendingDs ||
        checkpoint.doc.share.size !== 1 ||
        (bodyId && !canCheckpointBody(checkpoint.doc.getMap('object'))) ||
        (acceptsObject &&
          (!acceptsObject(checkpoint.getObject()) ||
            !canCheckpointKeys(checkpoint.doc)))
      ) {
        return null;
      }
      return checkpoint.getState();
    } finally {
      checkpoint.undoManager.destroy();
      checkpoint.doc.destroy();
    }
  }

  /** Give `bodyId` for a body: the id of the page or row whose body it is. */
  constructor(
    state?: Uint8Array | string | Uint8Array[] | string[] | null,
    private readonly bodyId?: string
  ) {
    this.doc = new Y.Doc();
    // Yjs tidies up the marks in a text after it received a change, and expects
    // that to be sent on. Here it is not, and this device would differ.
    this.doc.on('afterTransaction', (transaction) => {
      transaction._needFormattingCleanup = false;
    });
    this.undoManager = new Y.UndoManager(this.doc.getMap('object'), {
      deleteFilter: (item) => !writtenByOthers(item, this.doc.clientID),
      trackedOrigins: new Set([ORIGIN]),
    });

    if (state) {
      if (Array.isArray(state)) {
        for (const update of state) {
          Y.applyUpdate(
            this.doc,
            typeof update === 'string' ? toUint8Array(update) : update
          );
        }
      } else {
        Y.applyUpdate(
          this.doc,
          typeof state === 'string' ? toUint8Array(state) : state
        );
      }
    }
  }

  /** Undo never takes back an update that is not `undoable`. */
  public update(
    schema: z.ZodSchema,
    object: z.infer<typeof schema>,
    { undoable = true }: { undoable?: boolean } = {}
  ): Uint8Array | null {
    if (!schema.safeParse(object).success) {
      throw new Error('Invalid object', schema.safeParse(object).error);
    }

    const objectSchema = this.extractType(schema, object);
    if (!(objectSchema instanceof z.ZodObject)) {
      throw new Error('Schema must be a ZodObject');
    }

    const updates: Uint8Array[] = [];
    const onUpdateCallback: (update: Uint8Array) => void = (update) => {
      updates.push(update);
    };

    this.doc.on('update', onUpdateCallback);

    const objectMap = this.doc.getMap('object');
    this.isBody = objectSchema === richTextContentSchema;
    // Not part of what can be undone: others may have written in them since.
    this.doc.transact(() => {
      this.makeContainers(
        objectSchema,
        object as Record<string, unknown>,
        objectMap
      );
      if (this.isBody)
        prepareBlockText(
          this.doc,
          objectMap.get('blocks') as Y.Map<any>,
          (object as any).blocks
        );
    });
    this.doc.transact(
      () => {
        this.applyObjectChanges(objectSchema, object, objectMap);

        const parseResult = schema.safeParse(this.getObject());
        if (!parseResult.success) {
          throw new Error('Invalid object', parseResult.error);
        }
      },
      undoable ? ORIGIN : undefined
    );

    this.doc.off('update', onUpdateCallback);

    if (updates.length === 0) {
      return null;
    }

    return updates.length === 1 ? updates[0]! : mergeUpdates(updates);
  }

  /** The next update is undone by itself, not together with the last one. */
  public closeUndoStep() {
    this.undoManager.stopCapturing();
  }

  public undo(): Uint8Array | null {
    const updates: Uint8Array[] = [];
    const onUpdateCallback: (update: Uint8Array) => void = (update) => {
      updates.push(update);
    };

    this.doc.on('update', onUpdateCallback);
    this.undoManager.undo();
    this.doc.off('update', onUpdateCallback);

    if (updates.length === 0) {
      return null;
    }

    if (updates.length > 1) {
      throw new Error('Invalid number of updates');
    }

    const update = updates[0];
    if (!update) {
      return null;
    }

    return update;
  }

  public redo(): Uint8Array | null {
    const updates: Uint8Array[] = [];
    const onUpdateCallback: (update: Uint8Array) => void = (update) => {
      updates.push(update);
    };

    this.doc.on('update', onUpdateCallback);
    this.undoManager.redo();
    this.doc.off('update', onUpdateCallback);

    if (updates.length === 0) {
      return null;
    }

    if (updates.length > 1) {
      throw new Error('Invalid number of updates');
    }

    const update = updates[0];
    if (!update) {
      return null;
    }

    return update;
  }

  public hasRecord(key: string): boolean {
    return this.doc.getMap('object').get(key) instanceof Y.Map;
  }

  public getObject<T>(): T {
    const objectMap = this.doc.getMap('object');
    return (
      objectMap.get('type') === 'rich_text'
        ? readBody(objectMap, this.bodyId)
        : objectMap.toJSON()
    ) as T;
  }

  /**
   * Remembers a place in the text of a block by the character before it, to find
   * it again after others have written there. Null when the block has no text
   * that several people can write in yet.
   */
  public trackPlace(blockId: string, offset: number): (() => number) | null {
    const read = () => {
      const blocks = this.doc.getMap<any>('object').get('blocks');
      const block = blocks instanceof Y.Map ? blocks.get(blockId) : null;
      return block instanceof Y.Map ? block.get('content') : null;
    };
    const text = read();
    if (!(text instanceof Y.Text) || offset > text.length) return null;
    const place = Y.createRelativePositionFromTypeIndex(text, offset, -1);
    return () => {
      const found = Y.createAbsolutePositionFromRelativePosition(
        place,
        this.doc
      );
      return found?.type === text ? found.index : offset;
    };
  }

  /**
   * Applies an edit of a body made by an app that knows what `form` says, unless
   * it would change what that app cannot show. Then this document is not to be
   * used any more. See `BODY_FORM`.
   */
  public applyEdit(update: Uint8Array, form = 0): EditResult {
    return applyOlderEdit(this.doc, update, form);
  }

  public applyUpdate(update: Uint8Array | string) {
    Y.applyUpdate(
      this.doc,
      typeof update === 'string' ? toUint8Array(update) : update
    );
  }

  public getState(): Uint8Array {
    return Y.encodeStateAsUpdate(this.doc);
  }

  public getEncodedState(): string {
    return fromUint8Array(this.getState());
  }

  /** Makes what will hold the values, where nothing holds them yet. */
  private makeContainers(
    schema: z.ZodObject | z.ZodRecord<any, any>,
    values: Record<string, any>,
    yMap: Y.Map<any>
  ) {
    const recordValue =
      schema instanceof z.ZodRecord &&
      this.extractType(schema.valueType, values);
    for (const [key, value] of Object.entries(values)) {
      if (value === null || value === undefined) continue;

      const valueSchema =
        schema instanceof z.ZodObject
          ? this.extractType(schema.shape[key], value)
          : recordValue;
      if (
        valueSchema instanceof z.ZodObject ||
        valueSchema instanceof z.ZodRecord
      ) {
        if (!isContainer(yMap.get(key), 'map')) {
          if (MADE_BY_ONE.has(valueSchema)) continue;
          makeContainer(this.doc, yMap, key, 'map');
        }
        this.makeContainers(valueSchema, value, yMap.get(key));
      } else if (
        // Any other list is one value, and the last one written is kept.
        valueSchema instanceof z.ZodArray &&
        valueSchema.element === blockLeafSchema &&
        !this.isBody
      ) {
        if (!isContainer(yMap.get(key), 'array'))
          makeContainer(this.doc, yMap, key, 'array');
      } else if (
        valueSchema instanceof z.ZodString &&
        valueSchema.description === ZOD_TEXT_DESCRIPTION
      ) {
        if (!isContainer(yMap.get(key), 'text'))
          makeContainer(this.doc, yMap, key, 'text');
      }
    }
  }

  private applyObjectChanges(
    schema: z.ZodObject,
    attributes: any,
    yMap: Y.Map<any>
  ) {
    const isBlock = this.isBody && schema === blockSchema;
    for (const [key, value] of Object.entries(attributes)) {
      if (isBlock && key === 'content') {
        this.writeBlockText(yMap, value as any);
        continue;
      }

      if (value === null || value === undefined) {
        if (yMap.has(key)) {
          yMap.delete(key);
        }

        continue;
      }

      const schemaField = this.extractType(schema.shape[key], value);
      if (schemaField instanceof z.ZodObject) {
        if (typeof value !== 'object') {
          throw new Error('Value must be an object');
        }

        let nestedMap = yMap.get(key);
        if (!(nestedMap instanceof Y.Map)) {
          nestedMap = new Y.Map();
          yMap.set(key, nestedMap);
        }

        this.applyObjectChanges(schemaField, value, nestedMap);
      } else if (schemaField instanceof z.ZodRecord) {
        if (typeof value !== 'object') {
          throw new Error('Value must be an object');
        }

        let nestedMap = yMap.get(key);
        if (!(nestedMap instanceof Y.Map)) {
          nestedMap = new Y.Map();
          yMap.set(key, nestedMap);
        }

        this.applyRecordChanges(schemaField, value, nestedMap);
      } else if (schemaField instanceof z.ZodArray) {
        if (!Array.isArray(value)) {
          throw new Error('Value must be an array');
        }

        let yArray = yMap.get(key);
        if (!(yArray instanceof Y.Array)) {
          yArray = new Y.Array();
          yMap.set(key, yArray);
        }

        this.applyArrayChanges(schemaField, value, yArray);
      } else if (
        schemaField instanceof z.ZodString &&
        schemaField.description === ZOD_TEXT_DESCRIPTION
      ) {
        if (typeof value !== 'string') {
          throw new Error('Value must be a string');
        }

        let yText = yMap.get(key);
        if (!(yText instanceof Y.Text)) {
          yText = new Y.Text();
          yMap.set(key, yText);
        }

        this.applyTextChanges(value, yText);
      } else {
        const currentValue = yMap.get(key);

        if (!isEqual(currentValue, value)) {
          yMap.set(key, value);
        }
      }
    }

    const deletedKeys = Array.from(yMap.keys()).filter(
      (key) => !Object.prototype.hasOwnProperty.call(attributes, key)
    );

    for (const key of deletedKeys) {
      if (isBlock && key === 'content') {
        this.writeBlockText(yMap, null);
        continue;
      }
      yMap.delete(key);
    }
  }

  private applyArrayChanges(
    schemaField: z.ZodArray<any>,
    value: Array<any>,
    yArray: Y.Array<any>
  ) {
    const itemSchema = this.extractType(schemaField.element, value);
    const length = value.length;

    for (let i = 0; i < length; i++) {
      const item = value[i];

      if (item === null || item === undefined) {
        const currentItem = yArray.get(i);
        if (currentItem !== null && currentItem !== undefined) {
          yArray.delete(i, 1);

          if (yArray.length > i) {
            yArray.insert(i, [null]);
          }
        }

        continue;
      }

      if (itemSchema instanceof z.ZodObject) {
        if (yArray.length <= i) {
          const nestedMap = new Y.Map();
          yArray.insert(i, [nestedMap]);
        }

        let nestedMap = yArray.get(i);
        if (!(nestedMap instanceof Y.Map)) {
          nestedMap = new Y.Map();
          yArray.delete(i, 1);
          yArray.insert(i, [nestedMap]);
        }

        this.applyObjectChanges(itemSchema, item, nestedMap);
      } else if (itemSchema instanceof z.ZodRecord) {
        if (yArray.length <= i) {
          const nestedMap = new Y.Map();
          yArray.insert(i, [nestedMap]);
        }

        let nestedMap = yArray.get(i);
        if (!(nestedMap instanceof Y.Map)) {
          nestedMap = new Y.Map();
          yArray.delete(i, 1);
          yArray.insert(i, [nestedMap]);
        }

        this.applyRecordChanges(itemSchema, item, nestedMap);
      } else if (
        itemSchema instanceof z.ZodString &&
        itemSchema.description === ZOD_TEXT_DESCRIPTION
      ) {
        if (yArray.length <= i) {
          const yText = new Y.Text();
          yArray.insert(i, [yText]);
        }

        let yText = yArray.get(i);
        if (!(yText instanceof Y.Text)) {
          yText = new Y.Text();
          yArray.delete(i, 1);
          yArray.insert(i, [yText]);
        }

        this.applyTextChanges(item, yText);
      } else {
        if (yArray.length <= i) {
          yArray.insert(i, [item]);
        } else {
          const currentItem = yArray.get(i);
          if (!isEqual(currentItem, item)) {
            yArray.delete(i);
            yArray.insert(i, [item]);
          }
        }
      }
    }

    if (yArray.length > length) {
      yArray.delete(length, yArray.length - length);
    }
  }

  private applyRecordChanges(
    schemaField: z.ZodRecord<any, any>,
    record: Record<any, any>,
    yMap: Y.Map<any>
  ) {
    const valueSchema = this.extractType(schemaField.valueType, record);
    for (const [key, value] of Object.entries(record)) {
      if (value === null || value === undefined) {
        if (yMap.has(key)) {
          yMap.delete(key);
        }

        continue;
      }

      if (valueSchema instanceof z.ZodObject) {
        if (typeof value !== 'object') {
          throw new Error('Value must be an object');
        }

        let nestedMap = yMap.get(key);
        if (!(nestedMap instanceof Y.Map)) {
          nestedMap = new Y.Map();
          yMap.set(key, nestedMap);
        }

        this.applyObjectChanges(valueSchema, value, nestedMap);
      } else if (valueSchema instanceof z.ZodRecord) {
        if (typeof value !== 'object') {
          throw new Error('Value must be an object');
        }

        let nestedMap = yMap.get(key);
        if (!(nestedMap instanceof Y.Map)) {
          nestedMap = new Y.Map();
          yMap.set(key, nestedMap);
        }

        this.applyRecordChanges(valueSchema, value, nestedMap);
      } else if (valueSchema instanceof z.ZodArray) {
        if (!Array.isArray(value)) {
          throw new Error('Value must be an array');
        }

        let yArray = yMap.get(key);
        if (!(yArray instanceof Y.Array)) {
          yArray = new Y.Array();
          yMap.set(key, yArray);
        }

        this.applyArrayChanges(valueSchema, value, yArray);
      } else if (
        valueSchema instanceof z.ZodString &&
        valueSchema.description === ZOD_TEXT_DESCRIPTION
      ) {
        if (typeof value !== 'string') {
          throw new Error('Value must be a string');
        }

        let yText = yMap.get(key);
        if (!(yText instanceof Y.Text)) {
          yText = new Y.Text();
          yMap.set(key, yText);
        }

        this.applyTextChanges(value, yText);
      } else {
        const currentValue = yMap.get(key);
        if (!isEqual(currentValue, value)) {
          yMap.set(key, value);
        }
      }
    }

    const deletedKeys = Array.from(yMap.keys()).filter(
      (key) => !Object.prototype.hasOwnProperty.call(record, key)
    );

    for (const key of deletedKeys) {
      if (this.isBody && schemaField.valueType === blockSchema)
        removeBlock(yMap, key);
      else yMap.delete(key);
    }
  }

  /** What was a list is a text by now, unless nothing in it changes. */
  private writeBlockText(block: Y.Map<any>, leaves: any[] | null | undefined) {
    const stored = block.get('content');
    if (stored instanceof Y.Text) {
      writeLeaves(stored, leaves ?? []);
    } else if (!stored && leaves?.length) {
      const text = new Y.Text();
      block.set('content', text);
      writeLeaves(text, leaves);
    }
  }

  private applyTextChanges(value: string, yText: Y.Text) {
    const currentText = yText.toString();
    const newText = value ? value.toString() : '';

    if (isEqual(currentText, newText)) {
      return;
    }

    const diffs = diffChars(currentText, newText);
    let index = 0;

    for (const diff of diffs) {
      if (diff.added) {
        yText.insert(index, diff.value);
        index += diff.value.length;
      } else if (diff.removed) {
        yText.delete(index, diff.value.length);
      } else {
        index += diff.value.length;
      }
    }
  }

  private extractType(schema: z.ZodType, value: unknown): z.ZodType {
    if (schema instanceof z.ZodOptional) {
      return this.extractType(schema.unwrap() as z.ZodType, value);
    }

    if (schema instanceof z.ZodNullable) {
      return this.extractType(schema.unwrap() as z.ZodType, value);
    }

    if (
      schema instanceof z.ZodUnion ||
      schema instanceof z.ZodDiscriminatedUnion
    ) {
      const options = schema.options as z.ZodType[];
      for (const option of options) {
        if (z.safeParse(option, value).success) {
          return this.extractType(option, value);
        }
      }
    }

    return schema;
  }
}
