import type { SkillDocument, SkillScope } from "./types.ts";

import { isMap, parseDocument } from "yaml";

const HEADER = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

export function parseFrontmatter(raw: string) {
  const match = HEADER.exec(raw);
  const found = match !== null;
  const header = parseDocument(found ? match[1] : "{}");
  if (header.errors.length || !isMap(header.contents)) throw new Error("Invalid skill frontmatter");
  const meta: Record<string, string> = {};
  for (const key of ["name", "description", "display_name", "version", "created", "updated"]) {
    const value = header.get(key);
    if (typeof value === "string" || typeof value === "number") meta[key] = String(value);
  }
  return { header, meta, body: raw.slice(found ? match[0].length : 0).replaceAll("\r\n", "\n").trim() };
}

// Retain native skill settings, including disable-model-invocation and nested metadata.
export function formatFrontmatter(doc: Pick<SkillDocument, "name" | "displayName" | "description" | "version" | "created" | "updated" | "body">, header = parseDocument("")): string {
  header.set("name", doc.name);
  header.set("description", doc.description);
  header.set("version", doc.version);
  header.set("created", doc.created);
  header.set("updated", doc.updated);
  if (doc.displayName?.trim() && doc.displayName.trim() !== doc.name) header.set("display_name", doc.displayName.trim());
  return "---\n" + header.toString({ lineWidth: 0 }) + "---\n" + doc.body;
}

export function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .replace(/--+/g, "-")
    .slice(0, 64);
}

export function today(): string {
  return new Date().toISOString().split("T")[0];
}

const SKILL_SIMILARITY_STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "how", "in", "into", "is", "it",
  "of", "on", "or", "that", "the", "this", "to", "use", "using", "with", "workflow", "procedure", "step",
  "steps", "guide", "skill", "skills", "repo", "project",
]);

export function tokenizeForSimilarity(input: string): string[] {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 1 && !SKILL_SIMILARITY_STOP_WORDS.has(token));
}

export function jaccardSimilarity(a: string[], b: string[]): number {
  const aSet = new Set(a);
  const bSet = new Set(b);
  if (aSet.size === 0 || bSet.size === 0) return 0;

  let intersection = 0;
  for (const token of aSet) {
    if (bSet.has(token)) intersection++;
  }

  const union = new Set([...aSet, ...bSet]).size;
  return union === 0 ? 0 : intersection / union;
}

export function buildSkillId(scope: SkillScope, slug: string, projectName?: string | null): string {
  return scope === "project" ? `project:${projectName ?? ""}:${slug}` : `global:${slug}`;
}

export function parseSkillId(skillId: string): { scope: SkillScope; projectName?: string; slug: string } | null {
  if (skillId.startsWith("global:")) {
    return { scope: "global", slug: skillId.slice("global:".length) };
  }

  if (skillId.startsWith("project:")) {
    const rest = skillId.slice("project:".length);
    const idx = rest.indexOf(":");
    if (idx <= 0 || idx === rest.length - 1) return null;
    return {
      scope: "project",
      projectName: rest.slice(0, idx),
      slug: rest.slice(idx + 1),
    };
  }

  return null;
}
