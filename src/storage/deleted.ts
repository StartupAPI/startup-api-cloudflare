/**
 * What a Durable Object keeps after its data was deleted: a marker that it is gone.
 *
 * `deleteAll()` leaves an object that looks brand new, and its constructor creates the tables again. So
 * work that was in flight during the deletion (an avatar upload, an entitlement refresh, a login through
 * a login method that could not be removed) would write into it and bring part of the user or account
 * back. The marker is written after the wipe and read when the object starts; the object's writing
 * methods refuse while it is there. It holds nothing about the user: only when the deletion happened.
 */
export function isMarkedDeleted(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'deleted_marker'").toArray().length > 0;
}

export function markDeleted(sql: SqlStorage): void {
  sql.exec('CREATE TABLE IF NOT EXISTS deleted_marker (deleted_at INTEGER)');
  sql.exec('INSERT INTO deleted_marker (deleted_at) VALUES (?)', Date.now());
}

/**
 * Delete every object under an R2 prefix. A listing returns at most 1000 keys, so one call is not
 * enough for a prefix that holds more: go on until the listing is no longer truncated.
 */
export async function deleteR2Prefix(bucket: R2Bucket, prefix: string): Promise<void> {
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix, cursor });
    const keys = listed.objects.map((object) => object.key);
    if (keys.length > 0) await bucket.delete(keys);
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
}
