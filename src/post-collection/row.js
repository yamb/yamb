import { StorageReadError, StorageUnsupportedError } from '../errors/index.js';
import { RowSchema } from '../schemas/zod.js';

export function requireSelect(storage, operation) {
  if (typeof storage.select !== 'function') {
    throw new StorageUnsupportedError(`storage does not support ${operation}`, {
      details: { operation }
    });
  }
}

export function readRow(raw, fields) {
  const row = {};

  for (const field of fields) {
    const result = RowSchema.shape[field].safeParse(raw?.[field]);

    if (!result.success) {
      throw new StorageReadError('corrupt stored post', {
        cause: result.error,
        details: { id: raw?.id, uri: raw?.uri, field }
      });
    }

    if (result.data !== undefined) {
      row[field] = result.data;
    }
  }

  return row;
}
