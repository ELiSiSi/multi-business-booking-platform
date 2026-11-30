export interface CursorData {
  createdAt: string;
  id: string;
}

const MAX_CURSOR_LENGTH = 256;

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function encodeCursor(data: CursorData): string {
  return Buffer.from(JSON.stringify(data), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string): CursorData | null {
  try {
    if (
      cursor.length === 0 ||
      cursor.length > MAX_CURSOR_LENGTH ||
      !BASE64URL_PATTERN.test(cursor)
    ) {
      return null;
    }

    const buffer = Buffer.from(cursor, 'base64url');

    // Reject non-canonical base64url input.
    if (buffer.toString('base64url') !== cursor) {
      return null;
    }

    const decoded = buffer.toString('utf8');
    const parsed: unknown = JSON.parse(decoded);

    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return null;
    }

    const keys = Object.keys(parsed);

    if (
      keys.length !== 2 ||
      !Object.prototype.hasOwnProperty.call(parsed, 'createdAt') ||
      !Object.prototype.hasOwnProperty.call(parsed, 'id')
    ) {
      return null;
    }

    const data = parsed as Record<string, unknown>;

    if (
      typeof data.createdAt !== 'string' ||
      typeof data.id !== 'string' ||
      !UUID_PATTERN.test(data.id)
    ) {
      return null;
    }

    const createdAt = new Date(data.createdAt);

    if (
      !Number.isFinite(createdAt.getTime()) ||
      createdAt.toISOString() !== data.createdAt
    ) {
      return null;
    }

    return {
      createdAt: data.createdAt,
      id: data.id,
    };
  } catch {
    return null;
  }
}