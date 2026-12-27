// https://github.com/bk-bf/t3code-server/issues/30
// oxlint-disable effecttsgo/node-builtin-import -- the history worker runs plain Node, without Effect services.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import { forkSession, getSessionMessages } from "@anthropic-ai/claude-agent-sdk";
import * as Schema from "effect/Schema";

import { field } from "./orchestration-v2/unknownField.ts";

const CHAIN_TYPES: ReadonlySet<unknown> = new Set([
  "user",
  "assistant",
  "attachment",
  "system",
  "progress",
]);
const SESSION_STATE_TYPES = [
  "history-suppression",
  "atis-latch",
  "tools-used",
  "content-replacement",
  "relocated",
  "custom-title",
  "ai-title",
];

const STATE_LINE = new RegExp(`"type":"(?:${SESSION_STATE_TYPES.join("|")})"`);
const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;
const ENTRY_UUID = /"uuid":"([0-9a-f-]{36})"/g;

const readLines = (path: string) =>
  NodeReadline.createInterface({
    input: NodeFS.createReadStream(path, { highWaterMark: 1 << 20 }),
    crlfDelay: Number.POSITIVE_INFINITY,
  });

const isBoundary = (entry: unknown) =>
  field(entry, "type") === "system" && field(entry, "subtype") === "compact_boundary";

function preservedUuids(boundary: unknown): ReadonlySet<string> | undefined {
  const metadata = field(boundary, "compactMetadata");
  const preserved = field(metadata, "preservedMessages");
  if (preserved == null) return field(metadata, "preservedSegment") == null ? new Set() : undefined;
  const uuids = field(preserved, "allUuids") ?? field(preserved, "uuids");
  return Array.isArray(uuids)
    ? new Set(uuids.filter((uuid) => typeof uuid === "string"))
    : undefined;
}

const isStateLine = (text: string) =>
  STATE_LINE.test(text) && SESSION_STATE_TYPES.includes(String(field(JSON.parse(text), "type")));

async function readCompaction(path: string, upToMessageId: string | undefined) {
  let line = -1;
  let boundary: { readonly line: number; readonly entry: unknown } | undefined;
  let since: Array<string> = [];
  let reached = false;
  for await (const text of readLines(path)) {
    line++;
    if (!reached && text.includes('"compact_boundary"')) {
      const entry: unknown = JSON.parse(text);
      if (isBoundary(entry)) {
        boundary = { line, entry };
        since = [];
      }
    }
    if (boundary !== undefined) since.push(text);
    reached ||=
      upToMessageId !== undefined &&
      text.includes(upToMessageId) &&
      field(JSON.parse(text), "uuid") === upToMessageId;
  }
  return boundary === undefined || (upToMessageId !== undefined && !reached)
    ? undefined
    : { boundary, since };
}

async function sinceCompaction(path: string, upToMessageId: string | undefined) {
  const compaction = await readCompaction(path, upToMessageId);
  if (compaction === undefined) return undefined;
  const { boundary, since } = compaction;
  const preserved = preservedUuids(boundary.entry);
  if (preserved === undefined) return undefined;
  const uuids = new Set<unknown>();
  const referenced = new Set(preserved);
  const sameAs = new Set<unknown>();
  const recent: Array<string> = [];
  let summarized = false;
  const noteDefinitions = (entry: unknown) => {
    const definitions = field(field(entry, "attachment"), "surfacedDefinitions");
    if (!Array.isArray(definitions)) return;
    for (const definition of definitions) sameAs.add(field(definition, "sameAs") ?? undefined);
  };
  for (const text of since) {
    if (text.trim() === "") continue;
    const entry: unknown = JSON.parse(text);
    if (!CHAIN_TYPES.has(field(entry, "type"))) {
      if (SESSION_STATE_TYPES.includes(String(field(entry, "type")))) recent.push(text);
      continue;
    }
    const parent = field(entry, "parentUuid");
    if (parent != null && field(entry, "isSidechain") !== true && !uuids.has(parent)) {
      return undefined;
    }
    summarized ||= field(entry, "isCompactSummary") === true;
    for (const [uuid] of text.matchAll(UUID)) referenced.add(uuid);
    noteDefinitions(entry);
    uuids.add(field(entry, "uuid"));
    recent.push(text);
  }
  if (!summarized) return undefined;
  const earlier: Array<string> = [];
  let line = -1;
  for await (const text of readLines(path)) {
    if (++line >= boundary.line) break;
    if (isStateLine(text)) {
      earlier.push(text);
      continue;
    }
    if (![...text.matchAll(ENTRY_UUID)].some(([, uuid]) => referenced.has(uuid!))) continue;
    const entry: unknown = JSON.parse(text);
    const uuid = field(entry, "uuid");
    if (!CHAIN_TYPES.has(field(entry, "type")) || !referenced.has(String(uuid))) continue;
    noteDefinitions(entry);
    uuids.add(uuid);
    earlier.push(text);
  }
  sameAs.delete(undefined);
  return [...sameAs].every((uuid) => uuids.has(uuid)) ? [...earlier, ...recent] : undefined;
}

async function findTranscript(configDir: string, sessionId: string) {
  const projects = NodePath.join(configDir, "projects");
  const found: Array<string> = [];
  for (const project of await NodeFSP.readdir(projects)) {
    const path = NodePath.join(projects, project, `${sessionId}.jsonl`);
    if (NodeFS.existsSync(path)) found.push(path);
  }
  return found.length === 1 ? found[0] : undefined;
}

async function copySinceCompaction<A extends { readonly sessionId: string }>(
  input: { readonly sessionId: string; readonly upToMessageId?: string },
  fork: () => Promise<A>,
): Promise<A | undefined> {
  const configured = process.env.CLAUDE_CONFIG_DIR;
  const configDir = configured ?? NodePath.join(NodeOS.homedir(), ".claude");
  let isolated: string | undefined;
  try {
    const source = await findTranscript(configDir, input.sessionId);
    if (source === undefined) return undefined;
    const kept = await sinceCompaction(source, input.upToMessageId);
    if (kept === undefined) return undefined;
    const project = NodePath.dirname(source);
    isolated = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-claude-lane-"));
    const isolatedProject = NodePath.join(isolated, "projects", NodePath.basename(project));
    await NodeFSP.mkdir(isolatedProject, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(isolatedProject, `${input.sessionId}.jsonl`),
      kept.map((text) => `${text}\n`),
      { mode: 0o600 },
    );
    process.env.CLAUDE_CONFIG_DIR = isolated;
    const forked = await fork();
    const copy = `${forked.sessionId}.jsonl`;
    await NodeFSP.copyFile(NodePath.join(isolatedProject, copy), NodePath.join(project, copy));
    return forked;
  } catch {
    return undefined;
  } finally {
    if (configured === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = configured;
    if (isolated !== undefined) await NodeFSP.rm(isolated, { recursive: true, force: true });
  }
}

const decodeLaneOptions = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      dir: Schema.optionalKey(Schema.String),
      upToMessageId: Schema.optionalKey(Schema.String),
      title: Schema.optionalKey(Schema.String),
      sinceCompaction: Schema.optionalKey(Schema.Boolean),
    }),
  ),
);

/** Copies a session for a lane, from its last compaction on. False: the caller copies all of it. */
export async function writeLaneCopy(
  method: string | undefined,
  sessionId: string,
  rawOptions: string | undefined,
): Promise<boolean> {
  if (method !== "forkSession") return false;
  const { sinceCompaction: isLane, ...options } = decodeLaneOptions(rawOptions ?? "{}");
  if (isLane !== true) return false;
  const copy = await copySinceCompaction({ ...options, sessionId }, async () => {
    const forked = await forkSession(sessionId, options);
    const headMessageId = await getSessionMessages(forked.sessionId, options)
      .then((messages) => messages.at(-1)?.uuid)
      .catch(() => undefined);
    return headMessageId === undefined ? forked : { ...forked, headMessageId };
  });
  if (copy === undefined) return false;
  process.stdout.write(JSON.stringify(copy));
  return true;
}
