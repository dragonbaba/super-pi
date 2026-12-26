import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getSkillDirectoryRules } from "@super-pi/coding-agent";
import { scanContent } from "./content-scanner.ts";
import {
  buildSkillId,
  formatFrontmatter,
  jaccardSimilarity,
  parseFrontmatter,
  parseSkillId,
  slugify,
  today,
  tokenizeForSimilarity,
} from "./skill-utils.ts";
import type { SkillDocument, SkillIndex, SkillResult, SkillScope } from "./types.ts";

interface SkillStoreOptions {
  globalSkillsDir: string;
  projectSkillsDir?: string | null;
  projectName?: string | null;
}

type StoredSkill = SkillDocument & { header: ReturnType<typeof parseFrontmatter>["header"] };

interface SkillLocation {
  skillId: string;
  scope: SkillScope;
  slug: string;
  fileName: string;
  path: string;
  projectName?: string;
}

const LIST_SECTIONS = new Set(["procedure", "pitfalls", "verification"]);

function normalizeSectionName(section: string): string {
  return section.replace(/^#+\s*/, "").trim();
}

function isExactSectionHeader(line: string, section: string): boolean {
  const heading = line.trim().match(/^##\s+(.+?)\s*$/);
  if (!heading) return false;
  return heading[1].trim().toLowerCase() === section.trim().toLowerCase();
}

function looksLikeJsonArray(content: string): boolean {
  const trimmed = content.trim();
  return trimmed.startsWith("[") && trimmed.endsWith("]");
}

function looksLikeJsonObject(content: string): boolean {
  const trimmed = content.trim();
  return trimmed.startsWith("{") && trimmed.endsWith("}");
}

function formatPatchList(section: string, items: string[]): string {
  const cleaned = items.map((item) => item.trim()).filter(Boolean);
  if (cleaned.length === 0) return "";
  const key = section.trim().toLowerCase();
  if (key === "pitfalls") {
    return cleaned.map((item) => `- ${item.replace(/^[-*]\s+/, "")}`).join("\n");
  }
  // Procedure / Verification default to ordered steps.
  return cleaned
    .map((item, index) => `${index + 1}. ${item.replace(/^\d+\.\s+/, "").replace(/^[-*]\s+/, "")}`)
    .join("\n");
}

/**
 * Normalize/validate free-form patch content so LLM format drift cannot wipe
 * or splice skill sections. Coerces JSON string arrays into Markdown lists for
 * list-shaped sections and rejects empty / object / header-injecting payloads.
 */
export function normalizeSkillPatchContent(
  section: string,
  rawContent: string,
): { content: string } | { error: string } {
  const sectionName = normalizeSectionName(section);
  if (!sectionName) {
    return { error: "section is required for patch." };
  }

  let content = typeof rawContent === "string" ? rawContent.trim() : "";
  if (!content) {
    return {
      error: "New content is required for patch. Prefer structured fields (procedure_steps, pitfalls, verification_steps, when_to_use) over free-form content.",
    };
  }

  if (looksLikeJsonObject(content)) {
    return {
      error: "Patch content looks like a JSON object. Provide Markdown section body or a string array via structured fields.",
    };
  }

  if (looksLikeJsonArray(content)) {
    try {
      const parsed: unknown = JSON.parse(content);
      if (!Array.isArray(parsed)) {
        return { error: "Patch content looks like JSON but is not a string array." };
      }
      const items = parsed
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter(Boolean);
      if (items.length === 0) {
        return { error: "Patch content JSON array must contain non-empty strings." };
      }
      const key = sectionName.toLowerCase();
      if (key === "when to use") {
        content = items.join("\n\n");
      } else if (LIST_SECTIONS.has(key)) {
        content = formatPatchList(sectionName, items);
      } else {
        content = items.map((item) => `- ${item}`).join("\n");
      }
    } catch {
      return {
        error: "Patch content looks like a JSON array but could not be parsed. Use Markdown or structured string[] fields.",
      };
    }
  }

  // Reject payloads that would inject extra ## sections mid-body.
  if (/^#{1,6}\s+\S/m.test(content)) {
    return {
      error: "Patch content must not include Markdown section headers (## ...). Patch only the body of the target section.",
    };
  }

  if (!content.trim()) {
    return { error: "New content is required for patch." };
  }

  return { content: content.trim() };
}

async function skillEntry(file: string) {
  try { return await fs.lstat(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

// Never follow a project-controlled .sp or skills link outside the selected roots.
async function checkRoot(root: string): Promise<boolean> {
  const parent = await skillEntry(path.dirname(root));
  if (parent && !parent.isDirectory()) throw new Error("Invalid skills parent directory");
  const dir = await skillEntry(root);
  if (dir && !dir.isDirectory()) throw new Error("Invalid skills directory");
  return !!dir;
}

async function destinationError(root: string, slug: string): Promise<SkillResult | undefined> {
  if (!await checkRoot(root)) return;
  const { skillFile, matcher } = getSkillDirectoryRules(root, await fs.readdir(root, { withFileTypes: true }));
  if (skillFile) {
    return { success: false, error: `${skillFile} defines a single skill. The host cannot discover child skills here. Choose another scope.` };
  }
  const child = path.join(root, slug);
  const excluded = matcher.ignores(`${slug}/`);
  if (!excluded && (await skillEntry(child))?.isDirectory()) {
    getSkillDirectoryRules(child, await fs.readdir(child, { withFileTypes: true }), root, matcher);
  }
  if (excluded || matcher.ignores(`${slug}/SKILL.md`)) {
    return { success: false, error: `Skill discovery ignores ${path.join(child, "SKILL.md")}. Choose another name or scope.` };
  }
}

// Retire the source while the complete copy is still private. Once a folder is
// public, another writer may edit any file without changing the folder's mtime.
async function publishSkillCopy(source: string, target: string, bundle: boolean): Promise<void> {
  const destination = path.dirname(target);
  const staging = await fs.mkdtemp(path.join(path.dirname(destination), ".moving-"));
  const staged = path.join(staging, "bundle");
  const definition = path.join(staged, "SKILL.md");
  let preserve = false;
  try {
    const before = await fs.lstat(source, { bigint: true });
    if (!before.isFile()) throw new Error("Invalid skill definition");
    if (bundle) {
      await fs.cp(path.dirname(source), staged, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
    } else {
      await fs.mkdir(staged);
      await fs.copyFile(source, definition, fs.constants.COPYFILE_EXCL);
    }
    const current = await fs.lstat(source, { bigint: true });
    if (before.dev !== current.dev || before.ino !== current.ino || before.ctimeNs !== current.ctimeNs
        || before.mtimeNs !== current.mtimeNs || before.size !== current.size || !(await fs.lstat(definition)).isFile()) {
      throw new Error("Skill definition changed while copying. Reload before retrying.");
    }
    if (await skillEntry(destination)) throw new Error("Skill destination already exists.");
    await fs.unlink(source);
    try {
      await fs.rename(staged, destination);
    } catch (publishError) {
      // A concurrent edit may have recreated the source. Never replace it.
      try { await fs.copyFile(definition, source, fs.constants.COPYFILE_EXCL); }
      catch (restoreError) {
        preserve = true;
        throw new AggregateError([publishError, restoreError], `Cannot restore ${source}. Recover the original from ${definition}.`);
      }
      throw publishError;
    }
  } finally {
    if (!preserve) await fs.rm(staging, { force: true, recursive: true });
  }
}

export class SkillStore {
  private readonly globalSkillsDir: string;
  private readonly projectSkillsDir: string | null;
  private readonly projectName: string | null;

  constructor(options: SkillStoreOptions) {
    this.globalSkillsDir = options.globalSkillsDir;
    this.projectSkillsDir = options.projectSkillsDir ?? null;
    this.projectName = options.projectName ?? null;
  }

  getProjectName(): string | null {
    return this.projectName;
  }

  async loadIndex(scope?: SkillScope): Promise<SkillIndex[]> {
    const locations = await this.collectLocations(scope);
    const skills: SkillIndex[] = [];

    for (const location of locations) {
      const doc = await this.readLocation(location);
      if (doc) skills.push(this.toIndex(doc));
    }

    return skills.sort((a, b) => {
      if (a.updated !== b.updated) return b.updated.localeCompare(a.updated);
      if (a.created !== b.created) return b.created.localeCompare(a.created);
      if (a.scope !== b.scope) return a.scope.localeCompare(b.scope);
      return (a.displayName || a.name).localeCompare(b.displayName || b.name);
    });
  }

  async loadSkill(skillId: string): Promise<StoredSkill | null> {
    const location = await this.findLocationById(skillId);
    if (!location) return null;
    return this.readLocation(location);
  }

  async create(name: string, description: string, body: string, scope: SkillScope): Promise<SkillResult> {
    name = name.trim();
    description = description.trim();
    body = body.trim();

    if (!name) return { success: false, error: "Skill name is required." };
    if (!description) return { success: false, error: "Skill description is required." };
    if (!body) return { success: false, error: "Skill body is required." };

    const scanError = scanContent(`${name} ${description} ${body}`);
    if (scanError) return { success: false, error: scanError };

    const slug = slugify(name);
    if (!slug) return { success: false, error: "Skill name produces empty slug." };

    const root = this.getScopeRoot(scope);
    if (!root) {
      return { success: false, error: "Project skills require an active project." };
    }

    const skillId = buildSkillId(scope, slug, this.projectName);
    const directory = path.join(root, slug);
    for (const location of await this.scanScope(root, scope, this.projectName ?? undefined)) {
      if (location.skillId === skillId) {
        return {
          success: false,
          error: `Skill '${slug}' already exists (${skillId}). Use 'patch' or 'update' to update it.`,
          conflictType: "duplicate",
          similarSkillIds: [skillId],
          suggestedAction: "patch",
        };
      }
      if (!path.relative(directory, location.path).startsWith(".." + path.sep)) {
        return { success: false, error: `Creating '${slug}' would hide ${location.path}. Choose a different name.` };
      }
    }

    if (scope === "global") {
      const similarSkillIds = await this.findSimilarGlobalSkillIds(slug, description);
      if (similarSkillIds.length > 0) {
        const targetId = similarSkillIds[0];
        return {
          success: false,
          error: `A similar global skill already exists (${targetId}). Enhance the existing skill with new learnings/failures using 'patch' or 'update' instead of creating a duplicate.`,
          conflictType: "similar",
          similarSkillIds,
          suggestedAction: "patch",
        };
      }

      const collidingNameSkillIds = await this.findNameCollisionGlobalSkillIds(slug, description);
      if (collidingNameSkillIds.length > 0) {
        const targetId = collidingNameSkillIds[0];
        return {
          success: false,
          error: `A near-name global skill already exists (${targetId}) but with different intent. Use a clearer differentiated name for the new skill, or patch/update the existing skill if the intent is actually the same.`,
          conflictType: "name-collision",
          similarSkillIds: collidingNameSkillIds,
          suggestedAction: "rename",
        };
      }
    }

    const filePath = path.join(directory, "SKILL.md");
    const blocked = await destinationError(root, slug);
    if (blocked) return blocked;
    await fs.mkdir(root, { recursive: true });
    const dir = await skillEntry(directory);
    if (dir && !dir.isDirectory()) throw new Error("Invalid skill directory");
    if (!dir) await fs.mkdir(directory);

    const displayName = name;
    const storedName = slug;
    const stamp = today();
    await fs.writeFile(filePath, formatFrontmatter({
      name: storedName,
      displayName,
      description,
      version: 1,
      created: stamp,
      updated: stamp,
      body,
    }), { flag: "wx" });

    return {
      success: true,
      message: `Skill '${displayName}' created as a ${scope} skill.`,
      fileName: path.basename(filePath),
      skillId,
      scope,
      path: filePath,
    };
  }

  async patch(skillId: string, section: string, newContent: string): Promise<SkillResult> {
    const sectionName = normalizeSectionName(section);
    if (!sectionName) return { success: false, error: "section is required for patch." };

    const normalized = normalizeSkillPatchContent(sectionName, newContent);
    if ("error" in normalized) return { success: false, error: normalized.error };
    const content = normalized.content;

    const scanError = scanContent(content);
    if (scanError) return { success: false, error: scanError };

    const doc = await this.loadSkill(skillId);
    if (!doc) return { success: false, error: `Skill '${skillId}' not found.` };

    const sectionHeader = `## ${sectionName}`;
    const lines = doc.body.split("\n");
    let found = false;
    const result: string[] = [];

    for (let i = 0; i < lines.length; i++) {
      if (isExactSectionHeader(lines[i], sectionName)) {
        result.push(sectionHeader);
        // Preserve multi-line body as discrete lines so later headers stay exact.
        for (const bodyLine of content.split("\n")) {
          result.push(bodyLine);
        }
        found = true;
        i++;
        while (i < lines.length && !lines[i].trim().startsWith("## ")) i++;
        if (i < lines.length) result.push(lines[i]);
      } else {
        result.push(lines[i]);
      }
    }

    if (!found) {
      if (result.length > 0 && result[result.length - 1] !== "") result.push("");
      result.push(sectionHeader);
      for (const bodyLine of content.split("\n")) {
        result.push(bodyLine);
      }
    }

    await this.atomicWrite(doc.path, formatFrontmatter({
      name: doc.name,
      displayName: doc.displayName,
      description: doc.description,
      version: doc.version + 1,
      created: doc.created,
      updated: today(),
      body: result.join("\n").trim(),
    }, doc.header));

    return {
      success: true,
      message: `Skill '${doc.displayName || doc.name}' section '${sectionName}' updated.`,
      fileName: doc.fileName,
      skillId: doc.skillId,
      scope: doc.scope,
      path: doc.path,
    };
  }

  async edit(skillId: string, description: string, body: string): Promise<SkillResult> {
    description = description.trim();
    body = body.trim();

    if (!description && !body) {
      return { success: false, error: "At least one of description or body is required." };
    }

    const doc = await this.loadSkill(skillId);
    if (!doc) return { success: false, error: `Skill '${skillId}' not found.` };

    const newDescription = description || doc.description;
    const newBody = body || doc.body;
    const scanError = scanContent(`${newDescription} ${newBody}`);
    if (scanError) return { success: false, error: scanError };

    await this.atomicWrite(doc.path, formatFrontmatter({
      name: doc.name,
      displayName: doc.displayName,
      description: newDescription,
      version: doc.version + 1,
      created: doc.created,
      updated: today(),
      body: newBody,
    }, doc.header));

    return {
      success: true,
      message: `Skill '${doc.displayName || doc.name}' updated.`,
      fileName: doc.fileName,
      skillId: doc.skillId,
      scope: doc.scope,
      path: doc.path,
    };
  }

  async move(skillId: string, targetScope: SkillScope): Promise<SkillResult> {
    const doc = await this.loadSkill(skillId);
    if (!doc) return { success: false, error: `Skill '${skillId}' not found.` };

    const parsed = parseSkillId(skillId);
    if (!parsed) return { success: false, error: `Skill '${skillId}' is invalid.` };

    if (doc.scope === targetScope) {
      return {
        success: true,
        message: `Skill '${doc.displayName || doc.name}' is already ${targetScope}.`,
        fileName: doc.fileName,
        skillId: doc.skillId,
        scope: doc.scope,
        path: doc.path,
      };
    }

    const targetRoot = this.getScopeRoot(targetScope);
    if (!targetRoot) {
      return { success: false, error: "Project skills require an active project." };
    }

    const targetSkillId = buildSkillId(targetScope, parsed.slug, this.projectName);
    const targetPath = path.join(targetRoot, parsed.slug, "SKILL.md");
    const blocked = await destinationError(targetRoot, parsed.slug);
    if (blocked) return blocked;
    if (await skillEntry(path.dirname(targetPath)) || await this.findLocationById(targetSkillId)) {
      return {
        success: false,
        error: `Cannot move '${doc.displayName || doc.name}' to ${targetScope}: ${targetSkillId} already exists.`,
        conflictType: "scope-conflict",
        similarSkillIds: [targetSkillId],
        suggestedAction: "rename",
      };
    }

    if (targetScope === "global") {
      const similarSkillIds = await this.findSimilarGlobalSkillIds(parsed.slug, doc.description);
      if (similarSkillIds.length > 0) {
        const targetId = similarSkillIds[0];
        return {
          success: false,
          error: `Cannot move '${doc.displayName || doc.name}' to global: a similar global skill already exists (${targetId}).`,
          conflictType: "similar",
          similarSkillIds,
          suggestedAction: "patch",
        };
      }

      const collidingNameSkillIds = await this.findNameCollisionGlobalSkillIds(parsed.slug, doc.description);
      if (collidingNameSkillIds.length > 0) {
        const targetId = collidingNameSkillIds[0];
        return {
          success: false,
          error: `Cannot move '${doc.displayName || doc.name}' to global: a near-name global skill already exists (${targetId}) with different intent.`,
          conflictType: "name-collision",
          similarSkillIds: collidingNameSkillIds,
          suggestedAction: "rename",
        };
      }
    }

    await fs.mkdir(targetRoot, { recursive: true });
    const bundle = doc.fileName === "SKILL.md";
    // Move the whole skill directory so relative scripts and references stay attached.
    if (bundle) {
      const from = path.dirname(doc.path), to = path.dirname(targetPath);
      try { await fs.rename(from, to); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
        await publishSkillCopy(doc.path, targetPath, true);
        await this.removeEmptyParents(from, this.getScopeRoot(doc.scope));
      }
    } else {
      await publishSkillCopy(doc.path, targetPath, false);
    }

    return {
      success: true,
      message: `Skill '${doc.displayName || doc.name}' moved to ${targetScope}.`,
      fileName: path.basename(targetPath),
      skillId: targetSkillId,
      scope: targetScope,
      path: targetPath,
    };
  }

  async delete(skillId: string): Promise<SkillResult> {
    const doc = await this.loadSkill(skillId);
    if (!doc) return { success: false, error: `Skill '${skillId}' not found.` };

    await fs.unlink(doc.path);
    if (path.basename(doc.path) === "SKILL.md") {
      await this.removeEmptyParents(path.dirname(doc.path), this.getScopeRoot(doc.scope));
    }

    return {
      success: true,
      message: `Skill '${doc.displayName || doc.name}' deleted.`,
      fileName: doc.fileName,
      skillId: doc.skillId,
      scope: doc.scope,
      path: doc.path,
    };
  }

  private getScopeRoot(scope: SkillScope): string | null {
    return scope === "global" ? this.globalSkillsDir : this.projectSkillsDir;
  }

  private async findSimilarGlobalSkillIds(candidateSlug: string, candidateDescription: string): Promise<string[]> {
    const NAME_SIMILARITY_THRESHOLD = 0.7;
    const DESCRIPTION_SIMILARITY_THRESHOLD = 0.75;

    const scored = await this.scoreGlobalSimilarity(candidateSlug, candidateDescription);

    return scored
      .filter((entry) => entry.nameSimilarity > NAME_SIMILARITY_THRESHOLD
        && entry.descriptionSimilarity > DESCRIPTION_SIMILARITY_THRESHOLD)
      .map((entry) => entry.skillId);
  }

  private async findNameCollisionGlobalSkillIds(candidateSlug: string, candidateDescription: string): Promise<string[]> {
    const NAME_SIMILARITY_THRESHOLD = 0.7;
    const DESCRIPTION_SIMILARITY_THRESHOLD = 0.75;

    const scored = await this.scoreGlobalSimilarity(candidateSlug, candidateDescription);

    return scored
      .filter((entry) => entry.nameSimilarity > NAME_SIMILARITY_THRESHOLD
        && entry.descriptionSimilarity <= DESCRIPTION_SIMILARITY_THRESHOLD)
      .map((entry) => entry.skillId);
  }

  private async scoreGlobalSimilarity(
    candidateSlug: string,
    candidateDescription: string,
  ): Promise<Array<{ skillId: string; nameSimilarity: number; descriptionSimilarity: number }>> {
    const globals = await this.loadIndex("global");
    const candidateNameTokens = tokenizeForSimilarity(candidateSlug.replace(/-/g, " "));
    const candidateDescriptionTokens = tokenizeForSimilarity(candidateDescription);

    return globals
      .map((skill) => {
        const nameTokens = tokenizeForSimilarity((skill.displayName || skill.name).replace(/-/g, " "));
        const descriptionTokens = tokenizeForSimilarity(skill.description || "");
        const nameSimilarity = jaccardSimilarity(candidateNameTokens, nameTokens);
        const descriptionSimilarity = jaccardSimilarity(candidateDescriptionTokens, descriptionTokens);

        return {
          skillId: skill.skillId,
          nameSimilarity,
          descriptionSimilarity,
        };
      })
      .sort((a, b) => {
        const byName = b.nameSimilarity - a.nameSimilarity;
        if (Math.abs(byName) > 0.0001) return byName;
        return b.descriptionSimilarity - a.descriptionSimilarity;
      });
  }

  private async collectLocations(scope?: SkillScope): Promise<SkillLocation[]> {
    const locations: SkillLocation[] = [];
    const seen = new Set<string>();

    if (!scope || scope === "global") {
      const globalLocations = await this.scanScope(this.globalSkillsDir, "global", this.projectName ?? undefined);
      for (const location of globalLocations) {
        if (seen.has(location.skillId)) continue;
        seen.add(location.skillId);
        locations.push(location);
      }
    }

    if ((!scope || scope === "project") && this.projectSkillsDir && this.projectName) {
      const projectLocations = await this.scanScope(this.projectSkillsDir, "project", this.projectName);
      for (const location of projectLocations) {
        if (seen.has(location.skillId)) continue;
        seen.add(location.skillId);
        locations.push(location);
      }
    }

    return locations;
  }

  private async scanScope(
    root: string,
    scope: SkillScope,
    projectName?: string,
  ): Promise<SkillLocation[]> {
    if (!await checkRoot(root)) return [];
    const results: SkillLocation[] = [];

    const walk = async (dir: string, inherited?: ReturnType<typeof getSkillDirectoryRules>["matcher"]): Promise<void> => {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      const { skillFile, matcher } = getSkillDirectoryRules(dir, entries, root, inherited);
      if (skillFile) {
        // The root itself and linked skills belong to the loader, never to movable child bundles.
        if (dir !== root && (await skillEntry(skillFile))?.isFile()) {
          const slug = path.basename(dir);
          results.push({ skillId: buildSkillId(scope, slug, projectName), scope, slug, fileName: "SKILL.md", path: skillFile, projectName });
        }
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const child = path.join(dir, entry.name);
        if (!matcher.ignores(path.relative(root, child).split(path.sep).join("/") + "/")) await walk(child, matcher);
      }

      if (dir !== root) return;

      for (const entry of entries) {
        if (!entry.isFile() || entry.name.startsWith(".") || !entry.name.endsWith(".md") || matcher.ignores(entry.name)) continue;
        const slug = slugify(path.basename(entry.name, ".md"));
        if (!slug) continue;
        results.push({
          skillId: buildSkillId(scope, slug, projectName),
          scope,
          slug,
          fileName: entry.name,
          path: path.join(dir, entry.name),
          projectName,
        });
      }
    };

    await walk(root);
    return results;
  }

  private async findLocationById(skillId: string): Promise<SkillLocation | null> {
    const parsed = parseSkillId(skillId);
    if (!parsed) return null;

    const locations = await this.collectLocations(parsed.scope);
    return locations.find((location) => location.skillId === skillId) ?? null;
  }

  private async readLocation(location: SkillLocation): Promise<StoredSkill | null> {
    try {
      const raw = await fs.readFile(location.path, "utf-8");
      const { header, meta, body } = parseFrontmatter(raw);
      const skillName = meta.name?.trim() || location.slug;
      const displayName = meta.display_name?.trim() || undefined;
      return {
        header,
        skillId: location.skillId,
        scope: location.scope,
        fileName: location.fileName,
        path: location.path,
        projectName: location.projectName,
        name: skillName,
        displayName,
        description: meta.description?.trim() || "",
        version: Number.parseInt(meta.version || "1", 10) || 1,
        created: meta.created || today(),
        updated: meta.updated || today(),
        body,
      };
    } catch {
      return null;
    }
  }

  private toIndex(doc: SkillDocument): SkillIndex {
    return {
      skillId: doc.skillId,
      scope: doc.scope,
      fileName: doc.fileName,
      path: doc.path,
      projectName: doc.projectName,
      name: doc.name,
      displayName: doc.displayName,
      description: doc.description,
      created: doc.created,
      updated: doc.updated,
    };
  }

  private async atomicWrite(filePath: string, content: string): Promise<void> {
    const dir = path.dirname(filePath);
    await fs.mkdir(dir, { recursive: true });

    const tempFile = path.join(
      dir,
      `.${path.basename(filePath)}.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );

    await fs.writeFile(tempFile, content, { encoding: "utf-8", flag: "wx" });
    try { await fs.rename(tempFile, filePath); }
    catch (error) { await fs.unlink(tempFile); throw error; }
  }

  private async removeEmptyParents(startDir: string, stopDir: string | null): Promise<void> {
    if (!stopDir) return;

    let current = startDir;
    while (current.startsWith(stopDir) && current !== stopDir) {
      try {
        const entries = await fs.readdir(current);
        if (entries.length > 0) return;
        await fs.rmdir(current);
        current = path.dirname(current);
      } catch {
        return;
      }
    }
  }
}
