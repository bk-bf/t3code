import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Hash from "effect/Hash";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";

import {
  ORCHESTRATION_CACHE_SCHEMA_VERSION,
  ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  StoredOrchestrationShellSnapshot,
  StoredOrchestrationThreadSnapshot,
  decodeOrDiscardOrchestrationCache,
} from "./orchestrationCache.ts";
import { COMPACT_THREAD_CACHE_SCHEMA_VERSION } from "./threadCacheEncoding.ts";
import { v2ShellSnapshot } from "../state/orchestrationV2TestFixtures.ts";

const environmentId = EnvironmentId.make("environment-cache-test");
const encodeStoredShellSnapshot = Schema.encodeSync(StoredOrchestrationShellSnapshot);
const decodeStoredShellSnapshotSync = Schema.decodeUnknownSync(StoredOrchestrationShellSnapshot);

const lane = {
  status: "open" as const,
  openedAt: "2026-06-20T00:00:00.000Z",
  collapsedAt: null,
  collapsedThroughRunOrdinal: 0,
  deliveredThroughRunOrdinal: 0,
};

class TestCacheDecodeError extends Schema.TaggedError<TestCacheDecodeError>()(
  "TestCacheDecodeError",
  {
    message: Schema.String,
  },
) {}

function cachedFieldPaths(schema: Schema.Top): ReadonlyArray<string> {
  const paths = new Set<string>();
  const visit = (ast: SchemaAST.AST, path: string, parents: ReadonlyArray<SchemaAST.AST>) => {
    if (parents.includes(ast)) return;
    const within = [...parents, ast];
    switch (ast._tag) {
      case "Literal":
        paths.add(`${path}=${String(ast.literal)}`);
        break;
      case "Objects":
        for (const field of ast.propertySignatures) {
          const fieldPath = `${path}.${String(field.name)}`;
          paths.add(fieldPath);
          visit(field.type, fieldPath, within);
        }
        for (const index of ast.indexSignatures) visit(index.type, `${path}.*`, within);
        break;
      case "Arrays":
        for (const element of [...ast.elements, ...ast.rest]) visit(element, `${path}[]`, within);
        break;
      case "Union":
        for (const member of ast.types) visit(member, path, within);
        break;
      case "Suspend":
        visit(ast.thunk(), path, within);
        break;
    }
  };
  visit(SchemaAST.toType(schema.ast), "", []);
  return [...paths].sort();
}

const fieldsFingerprint = (schema: Schema.Top) => Hash.string(cachedFieldPaths(schema).join("\n"));

describe("orchestration cache envelopes", () => {
  it.effect("discards V1-versioned cache envelopes after a decode failure", () =>
    Effect.gen(function* () {
      let discardCount = 0;
      const encodedShell = encodeStoredShellSnapshot({
        schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
        environmentId,
        snapshot: v2ShellSnapshot,
      });
      const decoded = Effect.try({
        try: () => decodeStoredShellSnapshotSync({ ...encodedShell, schemaVersion: 1 }),
        catch: (cause) => new TestCacheDecodeError({ message: String(cause) }),
      }).pipe(Effect.asSome);

      const result = yield* decodeOrDiscardOrchestrationCache(
        decoded,
        Effect.sync(() => {
          discardCount += 1;
        }),
      );

      expect(Option.isNone(result)).toBe(true);
      expect(discardCount).toBe(1);
    }),
  );

  // v0.1.15 wrote this same envelope (schema 3, with an origin) but its
  // decoder dropped `thread.group`, so resuming from it hides group membership.
  it.each([
    [3, "thread groups", ["group"]],
    [4, "user tasks and lanes", ["openUserTaskCount"]],
  ] as const)(
    "does not let a schema %i shell cache from a client without %s resume",
    (schemaVersion, _feature, dropped) => {
      const written = encodeStoredShellSnapshot({
        schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
        environmentId,
        snapshot: {
          ...v2ShellSnapshot,
          snapshotSequence: 42,
          threads: v2ShellSnapshot.threads.map((thread) => ({
            ...thread,
            group: { id: "pinned-pair", name: "Pinned pair" },
            openUserTaskCount: 1,
            lineage: { ...thread.lineage, sideChat: true, lane },
          })),
        },
        origin: {
          serverVersion: "0.1.16",
          databaseMigration: 154,
          omitIdleSubagents: true,
          omitOlderSettled: true,
          snapshotAt: 1_000,
        },
      });
      const writtenByOlderClient = {
        ...written,
        schemaVersion,
        snapshot: {
          ...written.snapshot,
          threads: written.snapshot.threads.map((thread) => {
            const { lane: _lane, ...lineage } = thread.lineage;
            const older: Record<string, unknown> = { ...thread };
            for (const field of dropped) delete older[field];
            return { ...older, lineage };
          }),
        },
      };

      let resumableOrigin: unknown;
      try {
        resumableOrigin = decodeStoredShellSnapshotSync(writtenByOlderClient).origin;
      } catch {
        resumableOrigin = undefined;
      }

      expect(resumableOrigin).toBeUndefined();
    },
  );

  it("raises the cache versions when a cached record gains a field", () => {
    expect(
      {
        shell: [
          ORCHESTRATION_CACHE_SCHEMA_VERSION,
          fieldsFingerprint(StoredOrchestrationShellSnapshot.fields.snapshot),
        ],
        thread: [
          ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
          COMPACT_THREAD_CACHE_SCHEMA_VERSION,
          fieldsFingerprint(StoredOrchestrationThreadSnapshot.fields.snapshot),
        ],
      },
      "The cached fields changed. Older clients dropped the new ones when they saved, so add 1000 to each version of that record, then record its new fingerprint here.",
    ).toEqual({ shell: [2004, -1026285969], thread: [2007, 2008, 725930410] });
  });
});
