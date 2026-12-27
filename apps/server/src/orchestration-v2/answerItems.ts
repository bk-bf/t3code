import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

/** What an agent told the user: its messages, and tool output it posted to stay in the chat. */
export const isAnswerItem = (item: {
  readonly type: string;
  readonly status: string;
  readonly persistentOutput?: boolean | undefined;
}) =>
  item.type === "assistant_message" ||
  (item.type === "dynamic_tool" && item.status === "completed" && item.persistentOutput === true);

/** The same items as stored rows. */
export const answerItemRows = (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  visible: Statement.Fragment,
) => sql`FROM orchestration_v2_projection_turn_items
            INDEXED BY orchestration_v2_projection_turn_items_window_ordinal_idx
            WHERE thread_id = ${threadId} ${visible}
              AND inline_work_output >= 0
              AND (type = 'assistant_message'
                OR (type = 'dynamic_tool' AND status = 'completed' AND inline_work_output = 1))`;
