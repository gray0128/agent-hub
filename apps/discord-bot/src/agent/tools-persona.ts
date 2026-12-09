import type { Context } from "@earendil-works/chord/context";
import {
  defineTool,
  type ToolExecutionResult,
  type ToolRegistration
} from "@earendil-works/pi-durable";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { redactSecrets, wrapUntrustedMynoteOutput } from "../redact";
import type { PersonaStorePort } from "../types";

export interface CreatePersonaToolsDeps {
  readonly personaStore: PersonaStorePort;
}

function textResult(text: string, isError = false): ToolExecutionResult {
  if (isError) {
    return {
      isError: true,
      output: [{ type: "text", text }]
    };
  }
  return {
    output: [{ type: "text", text }]
  };
}

export function createPersonaTools(deps: CreatePersonaToolsDeps): readonly ToolRegistration[] {
  const { personaStore } = deps;
  if (!personaStore.enabled) {
    return [];
  }

  const writeMemoryTool = defineTool({
    name: "assistant_memory_write",
    description:
      "Write or update the assistant's private working memory & journal in the dedicated my-note assistant buffer without Discord confirmation buttons. Cannot write '# SOUL' blocks. Use memctl for shared cross-machine engineering facts; use this tool for subjective observations, open threads, user interaction preferences, and assistant thoughts.",
    replay: "unsafe",
    parameters: obj({
      mode: oneOf(["append_memory", "replace_memory", "add_journal"], {
        description:
          "'append_memory' appends lines to the '# MEMORY' block; 'replace_memory' compacts/rewrites '# MEMORY'; 'add_journal' creates a standalone dated reflection/journal block."
      }),
      content: str({
        minLength: 1,
        maxLength: 12_000,
        description: "Markdown body to write (must not start with '# SOUL')."
      }),
      title: opt(
        str({
          maxLength: 120,
          description: "Optional heading used when mode='add_journal'."
        })
      )
    }),
    async execute(args, _api, context: Context): Promise<ToolExecutionResult> {
      try {
        const res = await personaStore.writeMemory(
          {
            mode: args.mode,
            content: args.content,
            title: args.title
          },
          context.abortSignal
        );
        if (!res.ok) {
          return textResult(redactSecrets(res.text), true);
        }
        return textResult(
          wrapUntrustedMynoteOutput({
            source: "assistant_memory_write",
            id: args.mode,
            content: res.text,
            truncated: false
          })
        );
      } catch (err) {
        if (context.abortSignal?.aborted) throw err;
        return textResult(redactSecrets(err instanceof Error ? err.message : String(err)), true);
      }
    }
  });

  return [writeMemoryTool as ToolRegistration];
}
