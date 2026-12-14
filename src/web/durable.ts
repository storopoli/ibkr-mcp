import { DurableObject } from "cloudflare:workers";
import { webRuntime } from "./client.ts";
import { environments, type Environment } from "./config.ts";
import type { WebResult, WebTool } from "./schema.ts";
import { Session } from "./session.ts";
import { executeWeb } from "./tools.ts";

export type WebRequest = { environment: Environment; tool: WebTool; args: unknown };
export type WebBackend = { run(request: WebRequest): Promise<WebResult> };

/**
 * One instance per credential set (idFromName("paper"), ...). It serialises IBKR calls so the
 * live session token, brokerage session and pacing limits are shared by every Worker invocation.
 */
export class IbkrSession extends DurableObject<Env> {
  #session?: Session;

  async #open(environment: Environment) {
    const stored = await this.ctx.storage.get<Environment>("environment");
    if (stored && stored !== environment) throw new Error("Durable Object environment mismatch");
    if (!stored) await this.ctx.storage.put("environment", environment);
    return (this.#session ??= new Session(environment, this.env, this.ctx.storage, webRuntime));
  }
  async run(request: WebRequest): Promise<WebResult> {
    if (!environments.includes(request.environment))
      return {
        ok: false,
        error: { code: "INVALID_ARGUMENTS", message: "Unknown environment.", retryable: false },
      };
    try {
      return await executeWeb(await this.#open(request.environment), request.tool, request.args, this.env);
    } catch {
      return {
        ok: false,
        environment: request.environment,
        error: { code: "INTERNAL_ERROR", message: "The IBKR session could not be opened.", retryable: true },
      };
    }
  }
  override async alarm() {
    const environment = await this.ctx.storage.get<Environment>("environment");
    if (environment && environments.includes(environment)) await (await this.#open(environment)).alarm();
  }
}
