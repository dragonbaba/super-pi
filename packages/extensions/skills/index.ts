import { createHash } from "node:crypto";
import { basename, join, resolve } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@super-pi/coding-agent";
import { SkillStore } from "./skill-store.ts";
import { registerSkillTool } from "./skill-tool.ts";

function currentStore(ctx: ExtensionContext): SkillStore {
  const globalSkillsDir = join(getAgentDir(), "skills");
  if (!ctx.isProjectTrusted(true)) return new SkillStore({ globalSkillsDir });
  const cwd = resolve(ctx.cwd);
  const key = process.platform === "win32" ? cwd.toLowerCase() : cwd;
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 24);
  const projectName = (basename(cwd).replaceAll(":", "-") || "root") + "--" + digest;
  return new SkillStore({ globalSkillsDir, projectSkillsDir: join(cwd, CONFIG_DIR_NAME, "skills"), projectName });
}

export default function skills(pi: ExtensionAPI): void {
  registerSkillTool(pi, currentStore);
  pi.registerCommand("skills", {
    description: "Manage global and trusted project skills",
    async handler(args, ctx) {
      const { runSkillsCommand } = await import("./skills-command.ts");
      await runSkillsCommand(pi, currentStore(ctx), args, ctx);
    },
  });
}
