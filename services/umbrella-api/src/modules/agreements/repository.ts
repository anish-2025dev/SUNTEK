import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { KeysetCursor } from '@suntek/contracts';
import type { Database, ProductAgreementsTable } from '@suntek/umbrella-db';
import { afterCursor, cursorTimestamp } from '../../http/pagination.js';

type Db = Kysely<Database> | Transaction<Database>;
export type AgreementRow = Selectable<ProductAgreementsTable>;

/** Serialises version allocation and publication per (product, agreement key). */
export async function lockAgreementKey(
  trx: Transaction<Database>,
  productId: string,
  agreementKey: string,
): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${`umbrella.agreement:${productId}:${agreementKey}`}, 0))`.execute(
    trx,
  );
}

export async function nextVersion(
  trx: Transaction<Database>,
  productId: string,
  agreementKey: string,
): Promise<number> {
  const r = await trx
    .selectFrom('umbrella.product_agreements')
    .select(sql<number>`coalesce(max(version), 0)::int + 1`.as('next'))
    .where('product_id', '=', productId)
    .where('agreement_key', '=', agreementKey)
    .executeTakeFirstOrThrow();
  return r.next;
}

export async function insertDraft(
  trx: Transaction<Database>,
  v: {
    productId: string;
    agreementKey: string;
    version: number;
    title: string;
    contentType: 'text/markdown' | 'application/pdf';
    objectKey: string;
    sha256: Buffer;
    createdBy: string;
  },
): Promise<AgreementRow> {
  return trx
    .insertInto('umbrella.product_agreements')
    .values({
      product_id: v.productId,
      agreement_key: v.agreementKey,
      version: v.version,
      title: v.title,
      content_type: v.contentType,
      immutable_object_key: v.objectKey,
      body_sha256: v.sha256,
      created_by: v.createdBy,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

export async function findAgreement(
  db: Db,
  productId: string,
  agreementId: string,
  forUpdate = false,
): Promise<AgreementRow | undefined> {
  const q = db
    .selectFrom('umbrella.product_agreements')
    .selectAll()
    .where('product_id', '=', productId)
    .where('agreement_id', '=', agreementId);
  return (forUpdate ? q.forNoKeyUpdate() : q).executeTakeFirst();
}

export async function retirePublished(
  trx: Transaction<Database>,
  productId: string,
  agreementKey: string,
): Promise<string | null> {
  const r = await trx
    .updateTable('umbrella.product_agreements')
    .set({ status: 'retired' })
    .where('product_id', '=', productId)
    .where('agreement_key', '=', agreementKey)
    .where('status', '=', 'published')
    .returning('agreement_id')
    .executeTakeFirst();
  return r?.agreement_id ?? null;
}

export async function publish(
  trx: Transaction<Database>,
  agreementId: string,
): Promise<AgreementRow> {
  return trx
    .updateTable('umbrella.product_agreements')
    .set({ status: 'published', published_at: sql<Date>`now()` })
    .where('agreement_id', '=', agreementId)
    .where('status', '=', 'draft')
    .returningAll()
    .executeTakeFirstOrThrow();
}

export async function listAgreements(
  db: Db,
  productId: string,
  limit: number,
  cursor: KeysetCursor | undefined,
): Promise<(AgreementRow & { cursor_ts: string })[]> {
  let q = db
    .selectFrom('umbrella.product_agreements')
    .selectAll()
    .select(cursorTimestamp('created_at').as('cursor_ts'))
    .where('product_id', '=', productId)
    .orderBy('created_at', 'desc')
    .orderBy('agreement_id', 'desc')
    .limit(limit + 1);
  if (cursor) q = q.where(afterCursor('created_at', 'agreement_id', cursor, 'desc'));
  return q.execute();
}
