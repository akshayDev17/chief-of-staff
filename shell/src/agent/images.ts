// The agent image tags the shell may start, and the one new runs start on
// (design-v3 2.4, 2.6; migration 0018). The agent image's pipeline writes
// them; the Worker only reads them.
//
//   readCurrentImage(db) -> AgentImage | undefined   the tag new runs start on
//   readImage(db, tag) -> AgentImage | undefined     a kept tag, e.g. the one a parked run started on
//
// A new run starts on the current tag and records it; a parked run resumes on
// the tag it recorded, never the current one (T22). Rolling the image back
// is pointing new runs at the previous tag: a new row in
// agent_image_releases, no Worker deploy, since every kept tag is already in
// the image map.

export interface AgentImage {
  tag: string;
  digest: string;
  seam: number;
  prompts: string;
}

const COLUMNS = "i.tag, i.digest, i.seam, i.prompts";

export async function readCurrentImage(db: D1Database): Promise<AgentImage | undefined> {
  const row = await db
    .prepare(`SELECT ${COLUMNS}, i.retired_at FROM agent_image_releases r JOIN agent_images i ON i.tag = r.tag ORDER BY r.id DESC LIMIT 1`)
    .first<AgentImage & { retired_at: string | null }>();
  // A retired tag is never current: the pipeline refuses to retire it.
  if (!row || row.retired_at) return undefined;
  const { retired_at: _, ...image } = row;
  return image;
}

export const readImage = async (db: D1Database, tag: string): Promise<AgentImage | undefined> =>
  (await db.prepare(`SELECT ${COLUMNS} FROM agent_images i WHERE i.tag = ? AND i.retired_at IS NULL`).bind(tag).first<AgentImage>()) ?? undefined;
