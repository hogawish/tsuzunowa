/* eslint-disable @typescript-eslint/no-explicit-any */
import { diffChars } from 'diff';
import { fromUint8Array, toUint8Array } from 'js-base64';
import { isEqual } from 'lodash-es';
import * as Y from 'yjs';
import { z } from 'zod/v4';

import {
  ZOD_BLOCKS_DESCRIPTION,
  ZOD_LEAVES_DESCRIPTION,
  ZOD_TEXT_DESCRIPTION,
} from '@colanode/core';

import { isRemoved, prepareBlockText, readBody, removeBlock, writtenByOthers } from './blocks';
import { writeLeaves } from './block-text';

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

export class YDoc {
  private readonly doc: Y.Doc;
  private readonly undoManager: Y.UndoManager;

  constructor(state?: Uint8Array | string | Uint8Array[] | string[]) {
    this.doc = new Y.Doc();
    // Yjs tidies up the marks in a text after a change is received, and expects
    // that to be sent on. Here it would only make this device differ.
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
    if (objectSchema.shape.blocks?.description === ZOD_BLOCKS_DESCRIPTION)
      prepareBlockText(this.doc, objectMap, object as never);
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

    return updates.length === 1 ? updates[0]! : Y.mergeUpdates(updates);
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
      objectMap.get('type') === 'rich_text' ? readBody(objectMap) : objectMap.toJSON()
    ) as T;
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

  private applyObjectChanges(
    schema: z.ZodObject,
    attributes: any,
    yMap: Y.Map<any>
  ) {
    for (const [key, value] of Object.entries(attributes)) {
      if (schema.shape[key] && this.extractType(schema.shape[key], value).description === ZOD_LEAVES_DESCRIPTION) {
        const current = yMap.get(key);
        if (current instanceof Y.Text) writeLeaves(current, (value as never) ?? []);
        else if ((value as unknown[] | null)?.length && !(current instanceof Y.Array)) {
          const text = new Y.Text();
          yMap.set(key, text);
          writeLeaves(text, value as never);
        }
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
      const current = yMap.get(key);
      if (current instanceof Y.Text && key === 'content') {
        writeLeaves(current, []);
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
      if (schemaField.description === ZOD_BLOCKS_DESCRIPTION) {
        const block = yMap.get(key);
        if (!isRemoved(block)) removeBlock(block);
        continue;
      }
      yMap.delete(key);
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
