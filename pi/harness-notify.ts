import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const sender = fileURLToPath(new URL("../notify.mjs", import.meta.url));

function run(mode: "--send" | "--init" | "--check", event?: object): Promise<boolean> {
  return new Promise((resolve) => {
    const child = execFile("node", [sender, mode], { timeout: 5000 },
      (error) => resolve(!error));
    child.stdin!.on("error", () => resolve(false));
    child.stdin!.end(event ? JSON.stringify(event) : undefined);
  });
}

export default function harnessNotify(pi: ExtensionAPI) {
  let session: string | undefined;
  let stop: string | undefined;
  let output = "";
  function reset() {
    session = stop = undefined;
    output = "";
  }
  const enabled = (ctx: ExtensionContext) => !!session && session === ctx.sessionManager.getSessionId();
  function send(ctx: ExtensionContext, status: string, text: string) {
    return run("--send", { session_id: ctx.sessionManager.getSessionId(), status, cwd: ctx.cwd,
      log_path: ctx.sessionManager.getSessionFile() ?? null, output: text });
  }

  pi.on("session_start", reset);
  pi.on("session_shutdown", reset);
  pi.registerCommand("harness-notify", {
    description: "本会话的 webhook 通知：status | init | on | off | test",
    handler: async (args, ctx) => {
      switch (args.trim()) {
        case "": case "status": {
          const ready = await run("--check");
          ctx.ui.notify(`通知${enabled(ctx) ? "已开启" : "已关闭"}；配置${ready ? "就绪（未联网）" : "未就绪，请检查模板、权限及脚本路径"}`, "info");
          return;
        }
        case "init": {
          const ok = await run("--init");
          ctx.ui.notify(ok ? "已初始化或保留已有配置；本会话开关不变" : "配置初始化失败", ok ? "info" : "warning");
          return;
        }
        case "on":
          session = ctx.sessionManager.getSessionId();
          ctx.ui.notify("仅本会话已开启通知", "info");
          return;
        case "off":
          reset();
          ctx.ui.notify("本会话已关闭通知", "info");
          return;
        case "test": {
          if (!enabled(ctx)) { ctx.ui.notify("本会话未开启，不发送测试通知", "info"); return; }
          const ok = await send(ctx, "test", "harness-notify test");
          ctx.ui.notify(ok ? "测试通知已送达" : "测试发送失败；请检查配置和接收端", ok ? "info" : "warning");
          return;
        }
        default: ctx.ui.notify("用法：/harness-notify status | init | on | off | test", "warning");
      }
    },
  });

  pi.on("message_end", ({ message }, ctx) => {
    if (!enabled(ctx) || message.role !== "assistant") return;
    stop = message.stopReason;
    output = message.content.filter(block => block.type === "text").map(block => block.text).join("\n").slice(-4096);
  });

  pi.on("agent_settled", async ({ aborted }, ctx) => {
    if (!enabled(ctx)) return;
    const status = aborted || stop === "aborted" ? "aborted"
      : stop === "error" ? "failed"
      : stop === "length" ? "truncated"
      : stop === "stop" ? "waiting_input" : "idle_unknown";
    const delivery = send(ctx, status, output);
    stop = undefined;
    output = "";
    if (!await delivery) console.error("harness-notify: delivery failed; check configuration, permissions and receiver");
  });
}
